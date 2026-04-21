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
  - filename: "<roomId>.jsonl"
  - jsonl:    Sequence[struct]. Element 0 is the initial snapshot; elements
              1..N are per-change diffs. Rows where a diff has no document
              changes (documentsAdded/Modified/Removed all empty) are dropped
              from both columns.
  - images:   Sequence[Image]. 1:1 with jsonl. images[0] is the initial
              snapshot's PNG; images[i>0] is the state after applying diff i.

The inner tldraw records (document `state`, `schema`) are stored as JSON
strings rather than structs — tldraw shape types have combinatorial schemas
that would explode pyarrow struct inference. Call json.loads() on those
fields to recover the original record.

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
from pathlib import Path

from datasets import Dataset, Features, Image, Sequence, Value
from huggingface_hub import HfApi
from huggingface_hub.utils import EntryNotFoundError, RepositoryNotFoundError


HERE = Path(__file__).resolve().parent
DATA_DEFAULT = HERE.parent / "data"


def jdumps(obj) -> str:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def find_screenshot(shots_dir: Path, ts: str) -> Path | None:
    prefix = f"{ts}__"
    for p in shots_dir.iterdir():
        if p.name.startswith(prefix) and p.suffix == ".png":
            return p
    return None


def diff_is_empty(diff: dict) -> bool:
    return (
        not diff.get("documentsAdded")
        and not diff.get("documentsModified")
        and not diff.get("documentsRemoved")
    )


def normalize_snapshot(snap: dict, ts: str) -> dict:
    tombstones = snap.get("tombstones") or {}
    return {
        "kind": "snapshot",
        "ts": ts,
        "prev": None,
        "clock": int(snap.get("clock", 0) or 0),
        "documentClock": int(snap.get("documentClock", 0) or 0),
        "tombstoneHistoryStartsAtClock": int(snap.get("tombstoneHistoryStartsAtClock", 0) or 0),
        "schemaJson": jdumps(snap.get("schema")),
        "documents": [jdumps(d) for d in snap.get("documents", [])],
        "tombstones": [{"id": k, "clock": int(v)} for k, v in tombstones.items()],
        "documentsAdded": [],
        "documentsModified": [],
        "documentsRemoved": [],
        "tombstonesAdded": [],
        "tombstonesRemoved": [],
    }


def normalize_diff(diff: dict) -> dict:
    t_added = diff.get("tombstonesAdded") or {}
    return {
        "kind": "diff",
        "ts": diff["ts"],
        "prev": diff.get("prev"),
        "clock": int(diff.get("clock", 0) or 0),
        "documentClock": int(diff.get("documentClock", 0) or 0),
        "tombstoneHistoryStartsAtClock": int(diff.get("tombstoneHistoryStartsAtClock", 0) or 0),
        "schemaJson": jdumps(diff.get("schema")),
        "documents": [],
        "tombstones": [],
        "documentsAdded": [jdumps(d) for d in diff.get("documentsAdded", [])],
        "documentsModified": [jdumps(d) for d in diff.get("documentsModified", [])],
        "documentsRemoved": list(diff.get("documentsRemoved", [])),
        "tombstonesAdded": [{"id": k, "clock": int(v)} for k, v in t_added.items()],
        "tombstonesRemoved": list(diff.get("tombstonesRemoved", [])),
    }


def build_row(data_root: Path, room: str) -> dict:
    snaps_dir = data_root / room / "snapshots"
    diffs_dir = data_root / room / "diffs"
    shots_dir = data_root / room / "screenshots"
    for d in (snaps_dir, diffs_dir, shots_dir):
        if not d.is_dir():
            raise SystemExit(f"missing directory: {d}")

    snap_files = sorted(p for p in snaps_dir.iterdir() if p.suffix == ".json")
    if not snap_files:
        raise SystemExit(f"no snapshots in {snaps_dir}")

    jsonl_rows: list[dict] = []
    images: list[str] = []

    # The "initial snapshot" is the first one with a rendered PNG. Leading
    # shape-empty snapshots emit a `<ts>.empty` sentinel rather than a PNG; we
    # skip those and anchor the trajectory on the first frame with content.
    anchor_idx = next(
        (i for i, sp in enumerate(snap_files) if find_screenshot(shots_dir, sp.stem) is not None),
        -1,
    )
    if anchor_idx < 0:
        raise SystemExit(
            f"no snapshot in {snaps_dir} has a rendered screenshot — "
            f"run `yarn render-screenshots` first."
        )
    anchor_sp = snap_files[anchor_idx]
    anchor_ts = anchor_sp.stem
    initial = json.loads(anchor_sp.read_text())
    jsonl_rows.append(normalize_snapshot(initial, anchor_ts))
    images.append(str(find_screenshot(shots_dir, anchor_ts)))
    skipped_leading = anchor_idx

    kept = skipped_empty = skipped_no_image = 0
    for sp in snap_files[anchor_idx + 1 :]:
        ts = sp.stem
        diff_path = diffs_dir / f"{ts}.json"
        if not diff_path.exists():
            raise SystemExit(f"missing diff for {ts} — run `yarn build-diffs` first")
        diff = json.loads(diff_path.read_text())
        if diff_is_empty(diff):
            skipped_empty += 1
            continue
        shot = find_screenshot(shots_dir, ts)
        if shot is None:
            skipped_no_image += 1
            continue
        jsonl_rows.append(normalize_diff(diff))
        images.append(str(shot))
        kept += 1

    print(
        f"[{room}] snapshots={len(snap_files)} kept={1 + kept} "
        f"(skipped: leading_empty={skipped_leading}, empty_diff={skipped_empty}, no_image={skipped_no_image})"
    )

    return {
        "filename": f"{room}.jsonl",
        "jsonl": jsonl_rows,
        "images": images,
    }


def features() -> Features:
    # Note: Sequence(dict) in datasets is reinterpreted as a dict-of-sequences.
    # Use the bare-list literal `[dict]` to get a true sequence-of-structs.
    tomb_struct = {"id": Value("string"), "clock": Value("int64")}
    jsonl_item = {
        "kind": Value("string"),
        "ts": Value("string"),
        "prev": Value("string"),
        "clock": Value("int64"),
        "documentClock": Value("int64"),
        "tombstoneHistoryStartsAtClock": Value("int64"),
        "schemaJson": Value("large_string"),
        "documents": Sequence(Value("large_string")),
        "tombstones": [tomb_struct],
        "documentsAdded": Sequence(Value("large_string")),
        "documentsModified": Sequence(Value("large_string")),
        "documentsRemoved": Sequence(Value("string")),
        "tombstonesAdded": [tomb_struct],
        "tombstonesRemoved": Sequence(Value("string")),
    }
    return Features(
        {
            "filename": Value("string"),
            "jsonl": [jsonl_item],
            "images": Sequence(Image()),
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
