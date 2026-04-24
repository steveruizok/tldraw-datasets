# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Setup

Node.js ≥ 20, Yarn 4 (via `corepack enable`). Yarn PnP — no `node_modules/` directory; imports resolve through `.pnp.cjs`. Playwright Chromium must be installed (`yarn playwright install chromium`) before running anything that renders screenshots.

## Commands

There is no test suite or linter configured. TypeScript compiles with `noEmit`; typecheck via `yarn tsc -p tsconfig.json` (covers `bin/` only — `renderer/` has its own `tsconfig.json`).

```bash
yarn clean-snapshots     --room=<id>                                   # snapshots_raw/ → snapshots/
yarn build-diffs         --room=<id>                                   # snapshots/ → diffs/
yarn build-keyframes     --room=<id> [--interval=100]                  # snapshots/ → keyframes/
yarn render-screenshots  --room=<id> [--limit=N] [--from=<base>] [--skip-existing] [--no-skip-empty-diffs]
yarn build-thumbnails    --room=<id> [--size=N] [--concurrency=N] [--skip-existing]
yarn cli snapshot        --room <id> [--frame N | --ts <ts>] [--out <path>]
yarn cli screenshot      --room <id> [--frame N | --ts <ts>] [--out <path>] [--bounds x,y,w,h] [--max-dim N]
yarn renderer:dev        # standalone Vite dev server on 127.0.0.1:5179
```

Pipeline for a new room (order matters — later steps read `snapshots/`):

1. Populate `snapshots_raw/` (hand-populated for now — no downloader script yet).
2. `yarn clean-snapshots --room=<id>` → builds `snapshots/`.
3. `yarn build-diffs --room=<id>` → builds `diffs/`.
4. `yarn build-keyframes --room=<id>` → builds `keyframes/`.
5. `yarn render-screenshots --room=<id>` → builds `screenshots/`.
6. `yarn build-thumbnails --room=<id>` → builds `thumbnails/`.
7. `uv run bin/publish-to-hf.py --clean-repo` → pushes to HF.
8. Discard `snapshots_raw/` and `snapshots/` — everything downstream (including `cli snapshot` reconstruction) works from `keyframes/` + `diffs/` alone.

`bin/cli.ts` parses both `--key value` and `--key=value`. The batch scripts (`build-diffs.ts`, `clean-snapshots.ts`, `render-screenshots.ts`, `build-thumbnails.ts`) only parse `--key=value`. Preserve the per-script convention when editing argparse.

## Architecture

### Data pipeline

Each room is `data/<roomId>/{snapshots_raw,snapshots,diffs,keyframes,screenshots,thumbnails}/`. Pipeline stages:

1. **`snapshots_raw/<ts>.json`** — raw full `RoomSnapshot` dumps as downloaded (input). No prefix. Kept until derived artifacts are published, then discardable.
2. **`snapshots/<index>_<ts>.json`** — clean id-keyed record map. Built by `bin/clean-snapshots.ts`. Shape: `{ "<id>": { id, typeName, ... } }` with `meta` and `lastChangedClock` stripped. Filenames carry a 6-digit chronological index (e.g. `000042_<ts>.json`).
3. **`diffs/<index>_<ts>.json`** — three-bucket deep-merge diff vs. the prior snapshot. Built by `bin/build-diffs.ts`. Shape:
   ```json
   {
     "added":   [ { "id": "<id>", ...full new record... } ],
     "updated": [ { "id": "<id>", ...deep-merge partial... } ],
     "removed": [ "<id>", ... ]
   }
   ```
   `updated` partials include only fields that changed (recursively). Arrays are atomic — any element change emits the full new array. First diff has every record in `added`.
4. **`keyframes/<index>_<ts>.json`** — verbatim copies of `snapshots/` files every 100 frames (0, 100, 200, …). Used as reconstruction anchors so consumers don't have to replay diffs from zero.
5. **`screenshots/<index>_<ts>__x<X>_y<Y>_w<W>_h<H>.png`** — rendered frame; world-space bbox is encoded in the filename so consumers don't need sidecar metadata. Snapshots with no shapes emit a zero-byte `<index>_<ts>.empty` sentinel.
6. **`thumbnails/<index>_<ts>.png`** — square padded thumbnails of screenshots (ffmpeg-backed). `.empty` sentinels produce plain white squares.

Filenames are zero-padded index + ISO timestamp (`:` → `-`), so **lexicographic sort = chronological**. Every script relies on this.

### Snapshot reconstruction

`yarn cli snapshot` reconstructs a full id-keyed snapshot at any frame:
1. Find the largest keyframe index ≤ target.
2. Load the keyframe as starting state.
3. Forward-apply each diff from `keyframe_index + 1` through `target_index` — `added` assigns, `updated` deep-merges, `removed` deletes.

The deep-merge semantics in `applyDiff`/`deepMerge` in `bin/cli.ts` must mirror the partial-diff generation in `partialDiff` in `bin/build-diffs.ts`. If you change one, change the other.

### Rendering pipeline

Screenshot generation in `bin/cli.ts` (`cmdScreenshot`) and `bin/render-screenshots.ts` drives a Vite-served React+tldraw page via Playwright. The flow is load-bearing and easy to break:

1. `spawn('yarn', ['renderer:dev'])` boots Vite at `http://127.0.0.1:5179`, poll-waited via `waitForServer`.
2. Chromium launches, page goto, then `waitForFunction(() => !!window.__tl)` — the page installs `window.__tl`, `window.__renderSnapshot`, and `window.__prepareSnapshotAtBounds` from its `onMount` in `renderer/src/main.tsx`.
3. Per snapshot: `page.evaluate` calls one of those two entry points.
   - `__renderSnapshot` → auto-fits shapes, returns a data URL + computed bounds (used for filename).
   - `__prepareSnapshotAtBounds` → `editor.zoomToBounds` for an explicit world-space box; the driver then `page.screenshot()`s the viewport. Requires two `requestAnimationFrame` ticks after `zoomToBounds` to let camera + DOM settle.

Both entry points accept a **clean id-keyed snapshot** (`{ [id]: record }`) — the renderer filters by `KEEP_TYPES`, rewrites asset URLs, and loads into the editor using `editor.store.schema.serialize()` as the schema (we don't persist the original schema).

Pitfalls specific to this pipeline:

- **Session records must be stripped on load.** `KEEP_TYPES` in `renderer/src/main.tsx` whitelists `document | page | shape | asset | binding`. Loading `instance` / `camera` / `pointer` / `user` / `instance_page_state` / `instance_presence` would leak another user's viewport into the render. (Our clean snapshots may still contain a `user` record; the renderer filter drops it.)
- **Asset URLs are rewritten.** `https://tldrawusercontent.com/…` → `${origin}/tldrawusercontent/…`, proxied by Vite (`renderer/vite.config.ts`). Without this, `editor.toImage()` hits CORS when inlining images. Any new asset host needs a matching proxy entry.
- **Watermark suppression depends on two things.** The license key in `renderer/src/main.tsx` is the public tldraw.com key; it works here because `LicenseManager` treats `127.0.0.1` as dev and skips the domain check. Additionally `renderer/index.html` hides `.tl-watermark_SEE-LICENSE` via CSS. Don't change the Vite host/port without re-checking this.
- **Empty-diff copy optimization.** `render-screenshots.ts` checks `diffs/<base>.json` — if `added/updated/removed` are all empty, it copies the previous PNG (re-named with the new base, preserving the world-bbox suffix parsed via `boundsFromName`) instead of re-rendering. Disable with `--no-skip-empty-diffs`.

### File layout

- `bin/cli.ts` — unified entry, dispatches to `cmdSnapshot` / `cmdScreenshot`. `cmdSnapshot` reconstructs via keyframe + forward diffs. `cmdScreenshot` renders a specific frame.
- `bin/clean-snapshots.ts` — `snapshots_raw/` → `snapshots/`. One-shot converter; preserves chronological order via a 6-digit prefix.
- `bin/build-diffs.ts` — `snapshots/` → `diffs/`. Full structural diff with deep-merge partials.
- `bin/render-screenshots.ts` — batched form of `cli screenshot` with the empty-diff copy optimization.
- `bin/build-thumbnails.ts` — `screenshots/` → `thumbnails/` via ffmpeg.
- `bin/publish-to-hf.py` — publishes each room as a row to the HF Hub. Parquet with polymorphic tldraw records stored as JSON strings (pyarrow struct inference doesn't cope with tldraw's combinatorial record schemas). Drops empty-diff and `.empty`-sentinel frames.
- `renderer/` — Vite+React app loaded by Playwright. `renderer/tsconfig.json` is separate from the root `tsconfig.json` (root excludes `renderer/`).
- `data/<roomId>/` — datasets. `snapshots_raw/` is the input; `snapshots/`, `diffs/`, `keyframes/`, `screenshots/`, `thumbnails/` are derived.
