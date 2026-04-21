# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Setup

Node.js ≥ 20, Yarn 4 (via `corepack enable`). Yarn PnP — no `node_modules/` directory; imports resolve through `.pnp.cjs`. Playwright Chromium must be installed (`yarn playwright install chromium`) before running anything that renders screenshots.

## Commands

There is no test suite or linter configured. TypeScript compiles with `noEmit`; typecheck via `yarn tsc -p tsconfig.json` (covers `bin/` only — `renderer/` has its own `tsconfig.json`).

```bash
yarn cli snapshot   --room <id> [--ts <ts>] [--out <path>]
yarn cli screenshot --room <id> [--ts <ts>] [--out <path>] [--bounds x,y,w,h] [--max-dim N]
yarn build-diffs         --room=<id>                      # snapshots/ → diffs/
yarn reconstruct         --room=<id> [--ts=<ts>] [--out=<path>]  # same as `cli snapshot`
yarn render-screenshots  --room=<id> [--limit=N] [--from=<ts>] [--skip-existing] [--no-skip-empty-diffs]
yarn renderer:dev        # standalone Vite dev server on 127.0.0.1:5179
```

CLI flag style is inconsistent by design: `bin/cli.ts` parses `--key value` / `--key=value`, while `bin/build-diffs.ts`, `bin/reconstruct.ts`, and `bin/render-screenshots.ts` only parse `--key=value`. When editing argparse, preserve the per-script convention.

## Architecture

### Data pipeline

Each room is `data/<roomId>/{snapshots,diffs,screenshots}/`. Pipeline stages:

1. **`snapshots/<ts>.json`** — raw full `RoomSnapshot` captures (input; checked in).
2. **`diffs/<ts>.json`** — per-snapshot delta vs. the prior snapshot. Built by `bin/build-diffs.ts`. First diff is a "base" with `prev: null` and every record in `documentsAdded`.
3. **`screenshots/<ts>__x<X>_y<Y>_w<W>_h<H>.png`** — rendered frame; world-space bbox is encoded in the filename so consumers don't need sidecar metadata. Snapshots with no shapes emit a zero-byte `<ts>.empty` sentinel.

Filenames are ISO timestamps with `:` → `-`, so **lexicographic sort = chronological**. Every script relies on this.

### The `lastChangedClock` invariant

`build-diffs.ts` and the diff chain never deep-equal records. They trust `lastChangedClock` on each document as a truthful per-record change signal — if it hasn't changed, the record hasn't changed. The previous-snapshot state in `build-diffs.ts` is kept cheap (`Map<id, lastChangedClock>`) rather than retaining full records. Don't introduce deep-equal fallbacks; if clocks look wrong, fix the upstream producer instead.

### Snapshot reconstruction

`reconstructSnapshot` in `bin/cli.ts` and `bin/reconstruct.ts` are parallel implementations of the same replay: walk diffs in lex order up to `--ts` (or latest), apply `documentsAdded` / `documentsModified` / `documentsRemoved` / `tombstones{Added,Removed}` into a `Map`, emit a `RoomSnapshot`-shaped object. Changes to replay semantics must be mirrored in both.

### Rendering pipeline

Screenshot generation in `bin/cli.ts` (`cmdScreenshot`) and `bin/render-screenshots.ts` drives a Vite-served React+tldraw page via Playwright. The flow is load-bearing and easy to break:

1. `spawn('yarn', ['renderer:dev'])` boots Vite at `http://127.0.0.1:5179`, poll-waited via `waitForServer`.
2. Chromium launches, page goto, then `waitForFunction(() => !!window.__tl)` — the page installs `window.__tl`, `window.__renderSnapshot`, and `window.__prepareSnapshotAtBounds` from its `onMount` in `renderer/src/main.tsx`.
3. Per snapshot: `page.evaluate` calls one of those two entry points.
   - `__renderSnapshot` → auto-fits shapes, returns a data URL + computed bounds (used for filename).
   - `__prepareSnapshotAtBounds` → `editor.zoomToBounds` for an explicit world-space box; the driver then `page.screenshot()`s the viewport. Requires two `requestAnimationFrame` ticks after `zoomToBounds` to let camera + DOM settle.

Four pitfalls specific to this pipeline:

- **Session records must be stripped on load.** `KEEP_TYPES` in `renderer/src/main.tsx` whitelists `document | page | shape | asset | binding`. Loading `instance` / `camera` / `pointer` / `user` / `instance_page_state` / `instance_presence` would leak another user's viewport into the render.
- **Asset URLs are rewritten.** `https://tldrawusercontent.com/…` → `${origin}/tldrawusercontent/…`, proxied by Vite (`renderer/vite.config.ts`). Without this, `editor.toImage()` hits CORS when inlining images. Any new asset host needs a matching proxy entry.
- **Watermark suppression depends on two things.** The license key in `renderer/src/main.tsx` is the public tldraw.com key; it works here because `LicenseManager` treats `127.0.0.1` as dev and skips the domain check. Additionally `renderer/index.html` hides `.tl-watermark_SEE-LICENSE` via CSS. Don't change the Vite host/port without re-checking this.
- **Empty-diff copy optimization.** `render-screenshots.ts` checks `diffs/<ts>.json` — if `documentsAdded/Modified/Removed` are all empty, it copies the previous PNG (re-named with the new timestamp, preserving the world-bbox suffix parsed via `boundsFromName`) instead of re-rendering. Disable with `--no-skip-empty-diffs`.

### File layout

- `bin/cli.ts` — unified entry, dispatches to `cmdSnapshot` / `cmdScreenshot`.
- `bin/build-diffs.ts`, `bin/reconstruct.ts`, `bin/render-screenshots.ts` — batch scripts. `reconstruct.ts` duplicates `cli snapshot`; `render-screenshots.ts` is the batched form of `cli screenshot` with the empty-diff optimization.
- `renderer/` — Vite+React app loaded by Playwright. `renderer/tsconfig.json` is separate from the root `tsconfig.json` (root excludes `renderer/`).
- `data/<roomId>/` — datasets (snapshots checked in; diffs/screenshots regenerable).
