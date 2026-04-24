#!/usr/bin/env -S uv run --quiet
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "datasets>=3.0",
#   "huggingface_hub>=0.26",
#   "pillow>=10",
# ]
# ///
"""
Publish tldraw-datasets to the Hugging Face Hub.

One row per room trajectory. Columns:
  - filename:   "<roomId>.parquet"
  - room_id:    room identifier
  - frames:     Sequence[struct]. One entry per non-empty-diff frame that also
                has a rendered screenshot. Each entry carries the diff plus,
                if this is a keyframe index (0, 100, 200, ...), the full clean
                snapshot at that frame.
  - images:     Sequence[Image]. 1:1 with frames; the rendered PNG showing the
                state *at* that frame.
  - thumbnails: Sequence[Image]. 1:1 with frames; square padded thumbnails.

The inner tldraw records are stored as JSON strings rather than structs —
tldraw records are polymorphic (shape.geo, shape.arrow, binding.arrow, etc.)
with divergent `props` schemas, which would cause pyarrow struct inference to
either explode or silently drop fields. Call `json.loads()` on those fields
to recover the original record.

Frames where the diff is empty (no document changes) or where the screenshot
is a `.empty` sentinel are dropped — they add no training signal.

Usage:
  uv run bin/publish-to-hf.py --clean-repo                     # push to default repo
  uv run bin/publish-to-hf.py --dry-run                        # build locally, don't push
  uv run bin/publish-to-hf.py --repo me/other --split train    # override target

Flags:
  --data        Root containing <roomId>/ dirs. Default: ./data
  --room        Room ID (repeatable). Default: every subdir of --data.
  --repo        HF dataset repo id. Default: steveruizoktldraw/tldraw-datasets
  --split       Dataset split name. Default: train.
  --private     Push as private.
  --dry-run     Build dataset in-memory and print; skip the push.
  --clean-repo  Before push, delete the existing data/ folder on the repo
                (removes the raw-file upload so only parquet remains).
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

from datasets import Dataset, Features, Image, Sequence, Value
from huggingface_hub import HfApi
from huggingface_hub.utils import EntryNotFoundError, RepositoryNotFoundError


HERE = Path(__file__).resolve().parent
DATA_DEFAULT = HERE.parent / "data"

# Indices at these 6-digit-prefixed frames are keyframes (verbatim copies of
# snapshots/). Keep in sync with how bin/ populates keyframes/.
INDEX_RE = re.compile(r"^(\d{6})_")


def jdumps(obj) -> str:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def parse_base(name: str) -> tuple[int, str] | None:
    """<index>_<ts>.json → (index, ts). Returns None if name doesn't match."""
    m = INDEX_RE.match(name)
    if not m:
        return None
    stem = name[: -len(".json")] if name.endswith(".json") else name
    index = int(m.group(1))
    ts = stem[len(m.group(0)) :]
    return index, ts


def find_screenshot(shots_dir: Path, base: str) -> Path | None:
    """Find a rendered PNG (not .empty) for the given <index>_<ts> base."""
    prefix = f"{base}__"
    for p in shots_dir.iterdir():
        if p.name.startswith(prefix) and p.suffix == ".png":
            return p
    return None


def diff_is_empty(diff: dict) -> bool:
    return (
        not diff.get("added")
        and not diff.get("updated")
        and not diff.get("removed")
    )


def build_row(data_root: Path, room: str) -> dict:
    room_dir = data_root / room
    diffs_dir = room_dir / "diffs"
    keyframes_dir = room_dir / "keyframes"
    shots_dir = room_dir / "screenshots"
    thumbs_dir = room_dir / "thumbnails"
    for d in (diffs_dir, shots_dir):
        if not d.is_dir():
            raise SystemExit(f"missing directory: {d}")

    diff_files = sorted(p for p in diffs_dir.iterdir() if p.suffix == ".json")
    if not diff_files:
        raise SystemExit(f"no diffs in {diffs_dir}")

    keyframe_names = (
        {p.name for p in keyframes_dir.iterdir() if p.suffix == ".json"}
        if keyframes_dir.is_dir()
        else set()
    )

    frames: list[dict] = []
    images: list[str] = []
    thumbnails: list[str] = []
    skipped_empty = skipped_no_image = skipped_no_thumb = 0

    for diff_path in diff_files:
        parsed = parse_base(diff_path.name)
        if parsed is None:
            raise SystemExit(f"unexpected filename (no 6-digit prefix): {diff_path.name}")
        index, ts = parsed
        base = diff_path.stem

        diff = json.loads(diff_path.read_text())
        if diff_is_empty(diff):
            skipped_empty += 1
            continue

        shot = find_screenshot(shots_dir, base)
        if shot is None:
            skipped_no_image += 1
            continue

        thumb = thumbs_dir / f"{base}.png"
        if not thumb.exists():
            skipped_no_thumb += 1
            continue

        keyframe_json: list[str] = []
        if diff_path.name in keyframe_names:
            snap = json.loads((keyframes_dir / diff_path.name).read_text())
            keyframe_json = [jdumps(rec) for rec in snap.values()]

        frames.append(
            {
                "index": index,
                "ts": ts,
                "is_keyframe": bool(keyframe_json),
                "keyframe_snapshot_json": keyframe_json,
                "added_json": [jdumps(r) for r in diff.get("added", [])],
                "updated_json": [jdumps(r) for r in diff.get("updated", [])],
                "removed": list(diff.get("removed", [])),
            }
        )
        images.append(str(shot))
        thumbnails.append(str(thumb))

    print(
        f"[{room}] diffs={len(diff_files)} kept={len(frames)} "
        f"(skipped: empty_diff={skipped_empty}, no_image={skipped_no_image}, no_thumb={skipped_no_thumb})"
    )

    return {
        "filename": f"{room}.parquet",
        "room_id": room,
        "frames": frames,
        "images": images,
        "thumbnails": thumbnails,
    }


def features() -> Features:
    # Note: Sequence(dict) in the `datasets` lib is reinterpreted as
    # dict-of-sequences. Use a bare `[dict]` to get a true sequence-of-structs.
    frame_struct = {
        "index": Value("int64"),
        "ts": Value("string"),
        "is_keyframe": Value("bool"),
        "keyframe_snapshot_json": Sequence(Value("large_string")),
        "added_json": Sequence(Value("large_string")),
        "updated_json": Sequence(Value("large_string")),
        "removed": Sequence(Value("string")),
    }
    return Features(
        {
            "filename": Value("string"),
            "room_id": Value("string"),
            "frames": [frame_struct],
            "images": Sequence(Image()),
            "thumbnails": Sequence(Image()),
        }
    )


def clean_repo(api: HfApi, repo: str) -> None:
    try:
        info = api.list_repo_tree(repo_id=repo, repo_type="dataset", path_in_repo="data")
        entries = list(info)
    except (EntryNotFoundError, RepositoryNotFoundError):
        print(f"[clean] no existing data/ on {repo}")
        return
    if not entries:
        print(f"[clean] data/ on {repo} already empty")
        return
    print(f"[clean] deleting existing data/ on {repo} ({len(entries)} top-level entries)")
    api.delete_folder(
        repo_id=repo,
        path_in_repo="data",
        repo_type="dataset",
        commit_message="Remove raw data/ tree; replaced by parquet",
    )


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, default=DATA_DEFAULT)
    ap.add_argument("--room", action="append", default=None)
    ap.add_argument("--repo", default="steveruizoktldraw/tldraw-datasets")
    ap.add_argument("--split", default="train")
    ap.add_argument("--private", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--clean-repo", action="store_true")
    args = ap.parse_args()

    rooms = args.room or [p.name for p in sorted(args.data.iterdir()) if p.is_dir()]
    if not rooms:
        raise SystemExit(f"no rooms found in {args.data}")
    print(f"rooms: {rooms}")

    rows = [build_row(args.data, r) for r in rooms]
    ds = Dataset.from_list(rows, features=features())
    print(ds)

    if args.dry_run:
        print("[dry-run] skipping push.")
        return

    api = HfApi()
    if args.clean_repo:
        clean_repo(api, args.repo)

    print(f"pushing → {args.repo} (split={args.split})")
    ds.push_to_hub(args.repo, split=args.split, private=args.private)
    print(f"done → https://huggingface.co/datasets/{args.repo}")


if __name__ == "__main__":
    main()
