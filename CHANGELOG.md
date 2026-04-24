# Changelog

## 2026-04-24

Rebuilt the on-disk data format and republished to Hugging Face.

### Format

- **`snapshots/`** — flat `{ [id]: record }` objects. `meta` and `lastChangedClock` stripped.
- **`diffs/`** — three-bucket `{ added, updated, removed }`. `added` holds full new records; `updated` holds deep-merge partials (only changed leaves, arrays atomic); `removed` is a flat id list. First diff contains every record in `added`.
- **`keyframes/`** — verbatim snapshot copies every 100 frames (0, 100, 200, …) as reconstruction anchors.
- **Filenames** across `snapshots/`, `diffs/`, `keyframes/`, `screenshots/`, `thumbnails/` now carry a 6-digit chronological index prefix (`000042_<ts>.json`) so lex sort still maps to chronological order while giving stable addressability.
- **HF parquet** — one row per room. `frames` sequence holds per-frame diffs + inline keyframe snapshots; record bodies stored as JSON strings (polymorphic tldraw records break pyarrow struct inference).

### Added

- `yarn build-keyframes --room=<id> [--interval=100]` — builds `keyframes/` from `snapshots/`.
- `yarn cli snapshot --frame <N>` — reconstructs any frame by loading the closest preceding keyframe and forward-applying diffs.
- `snapshots_raw/` directory convention for the original downloaded dumps (discardable once derived artifacts are built).

### Changed

- `bin/build-diffs.ts` rewritten for the new three-bucket format (structural diff; no longer relies on `lastChangedClock`).
- `bin/clean-snapshots.ts` added (`snapshots_raw/` → `snapshots/`, strips `meta`/`lastChangedClock`, adds 6-digit prefix).
- `bin/render-screenshots.ts` empty-diff optimization now reads the new `added/updated/removed` fields.
- `bin/publish-to-hf.py` rewritten for the new snapshot/diff shape.
- `renderer/src/main.tsx` accepts clean id-keyed snapshots and loads using the editor's current schema (no persisted `schema` field).
- `bin/cli.ts` `parseArgs` now honors `--key value` (space-separated) as the usage docs always claimed.

### Removed

- `bin/reconstruct.ts` — superseded by `yarn cli snapshot` + keyframe chain.
- Old raw `data/` tree on the HF repo (cleared by `--clean-repo` before pushing the new parquet).

## 2026-04-21

Initial release. One room (`1dUMRx3oRxs33vPdsy2uY`), 973 raw `RoomSnapshot` captures spanning 2026-04-01 to 2026-04-10. Diffs and screenshots derived and published to [`steveruizoktldraw/tldraw-datasets`](https://huggingface.co/datasets/steveruizoktldraw/tldraw-datasets) in the legacy `documentsAdded`/`documentsModified`/`documentsRemoved` format.
