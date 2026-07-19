# tldraw-datasets

Snapshot history datasets from tldraw rooms, with tools to diff, reconstruct, and render them back to PNGs.

Browse and download the dataset on [Hugging Face](https://huggingface.co/datasets/steveruizoktldraw/tldraw-datasets).

Each room under `data/<roomId>/` is a single editing session captured as a sequence of periodic JSON snapshots. You can use this repo as a static dataset (the raw snapshots + rendered PNGs are checked in) or as a workbench (regenerate diffs and screenshots with the included scripts).

## Layout

```
data/<roomId>/
  snapshots/    one JSON per point-in-time — the full RoomSnapshot
  diffs/        one JSON per snapshot — delta from the previous snapshot
  screenshots/  one PNG per snapshot — <ts>__x<X>_y<Y>_w<W>_h<H>.png

bin/            CLI + batch scripts (TypeScript, run via tsx)
renderer/       Vite + React app that drives screenshot generation
```

Snapshot filenames are ISO timestamps with `:` replaced by `-`, so lexicographic sort is chronological. PNG filenames append the world-space bounding box (`x`, `y`, `w`, `h`) of what the image covers, so consumers can lay the frames out in world coords without a sidecar metadata file.

## Data format

### `snapshots/<ts>.json`

A full tldraw [`RoomSnapshot`](https://github.com/tldraw/tldraw/blob/main/packages/sync-core/src/lib/server-types.ts) — the same shape a sync server produces. Top-level:

```jsonc
{
  "documentClock": 1828,
  "tombstoneHistoryStartsAtClock": 1,
  "schema": { "schemaVersion": 2, "sequences": { ... } },
  "tombstones": { "<recordId>": clock, ... },
  "documents": [
    { "state": { "id": "shape:...", "typeName": "shape", ... }, "lastChangedClock": N },
    ...
  ]
}
```

`lastChangedClock` on each record is a truthful per-record change signal — if it hasn't changed, the record hasn't changed. The included diff builder relies on this to avoid deep-equal.

### `diffs/<ts>.json`

Delta from the previous snapshot. The first snapshot's diff is a "base" (everything in `documentsAdded`, `prev: null`).

```jsonc
{
  "ts": "2026-04-03T07-13-37.320Z",
  "prev": "2026-04-03T07-13-29.392Z",
  "documentClock": 42,
  "tombstoneHistoryStartsAtClock": 1,
  "schema": { ... },
  "documentsAdded": [ { "state": { ... }, "lastChangedClock": N } ],
  "documentsModified": [ ... ],
  "documentsRemoved": [ "shape:id", ... ],
  "tombstonesAdded": { "shape:id": clock },
  "tombstonesRemoved": [ "shape:id", ... ]
}
```

For the reference room in this repo, the diff chain compresses to about 2% of the raw snapshot size (≈ 5 MB vs 294 MB).

### `screenshots/<ts>__x<X>_y<Y>_w<W>_h<H>.png`

A PNG rendered from the snapshot, with the world-space bounding box encoded in the filename. Snapshots with no shapes emit a zero-byte `<ts>.empty` sentinel instead.

## Setup

Requires Node.js ≥ 20 and Yarn 4 (enable via `corepack enable`).

```bash
yarn install
yarn playwright install chromium   # one-time, only if you'll render screenshots
```

## CLI

One unified entry point with two subcommands:

```bash
# Reconstruct a full RoomSnapshot JSON from the diff chain.
# --ts defaults to the latest snapshot; --out defaults to stdout.
yarn cli snapshot --room <roomId> [--ts <ts>] [--out <path>]

# Render a PNG for a snapshot.
# Without --bounds: auto-fits the shape bounding box.
# With --bounds:    renders exactly that world-space box.
yarn cli screenshot --room <roomId> [--ts <ts>] [--out <path>] \
                    [--bounds <x,y,w,h>] [--max-dim <N>]
```

Examples:

```bash
# Dump the latest snapshot of the reference room as JSON.
yarn cli snapshot --room 1dUMRx3oRxs33vPdsy2uY --out /tmp/latest.json

# Render a 1600px-max-side PNG of a specific timestamp.
yarn cli screenshot --room 1dUMRx3oRxs33vPdsy2uY --ts 2026-04-03T11-02-58.537Z

# Render exactly the world region (0,0)–(2000,2000) for that snapshot.
yarn cli screenshot --room 1dUMRx3oRxs33vPdsy2uY --ts 2026-04-03T11-02-58.537Z \
                    --bounds 0,0,2000,2000 --out /tmp/region.png
```

## Batch scripts

```bash
# Build the full diffs/ folder from snapshots/.
yarn build-diffs --room <roomId>

# Alternative reconstruction entry point (same as `cli snapshot`).
yarn reconstruct --room <roomId> [--ts <ts>] [--out <path>]

# Render PNGs for every snapshot in a room.
# Empty-diff frames are satisfied by copying the previous PNG.
yarn render-screenshots --room <roomId> [--limit <N>] [--from <ts>] \
                        [--skip-existing] [--no-skip-empty-diffs]

# Generate a synthetic rectangle-localization dataset.
yarn build-rectangles-dataset --count=1000 --out=data/synthetic-rectangles
```

## Synthetic rectangle dataset

`yarn build-rectangles-dataset` creates rendered tldraw screenshots containing 1-10
unfilled rectangle shapes plus exact labels for each rectangle. It uses the same
Playwright/Vite renderer as the room screenshot pipeline, but renders fixed page
bounds so the scale from page units to screen pixels is explicit.

Output layout:

```text
data/synthetic-rectangles/
  images/       rendered PNG screenshots
  snapshots/    clean id-keyed tldraw snapshots used to render each image
  labels.jsonl  one row per image
  metadata.json generator settings and label notes
```

Each `labels.jsonl` row contains:

```jsonc
{
  "image": "images/000000.png",
  "snapshot": "snapshots/000000.json",
  "pageBounds": { "x": 0, "y": 0, "w": 1024, "h": 768 },
  "origin": { "x": 0, "y": 0 },
  "scale": 1,
  "scaleX": 1,
  "scaleY": 1,
  "shapes": [
    {
      "type": "geo",
      "geo": "rectangle",
      "bbox": { "x": 100, "y": 80, "w": 240, "h": 160 },
      "screen_bbox": { "x": 100, "y": 80, "w": 240, "h": 160 },
      "fill": "none",
      "z": 0
    }
  ]
}
```

Useful options:

```bash
yarn build-rectangles-dataset --count=10000 --seed=7 \
  --page-width=1024 --page-height=768 --scale=1 \
  --min-rects=1 --max-rects=10 --overlap-rate=0.35
```

## Rendering internals

`bin/render-screenshots.ts` and `cli screenshot` both drive a tiny React + tldraw page (in `renderer/`) through Playwright:

1. Vite dev server serves `renderer/` at `http://127.0.0.1:5179`.
2. Playwright opens Chromium, loads the page, waits for the editor to mount.
3. For each snapshot, the driver evaluates `window.__renderSnapshot(snap)` (auto-bounds) or `window.__prepareSnapshotAtBounds(snap, box)` + `page.screenshot()` (explicit bounds).
4. Session-scoped records (`instance`, `instance_page_state`, `instance_presence`, `camera`, `pointer`, `user`) are stripped before loading the snapshot, so another user's camera / selection don't leak into the image.
5. Asset URLs under `tldrawusercontent.com` are rewritten through a Vite proxy so `toImage()` can inline them without CORS errors.
6. The tldraw watermark (`.tl-watermark_SEE-LICENSE`) is hidden via CSS in `renderer/index.html`.
