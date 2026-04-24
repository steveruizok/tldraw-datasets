import { createRoot } from 'react-dom/client'
import { Box, type Editor, FileHelpers, Tldraw } from 'tldraw'
import 'tldraw/tldraw.css'

// Record types that persist into a .tldr file. Session-scoped records
// (instance, instance_page_state, instance_presence, camera, pointer, user)
// are dropped — they'd pollute the loaded store and carry another user's
// camera / selection into our screenshot.
const KEEP_TYPES = new Set(['document', 'page', 'shape', 'asset', 'binding'])

// Public tldraw.com license (checked into @tldraw/dotcom-shared). Domain list
// doesn't include localhost, but LicenseManager treats http://127.0.0.1 as dev,
// so the domain check is bypassed and the watermark is suppressed.
const TLDRAW_LICENSE_KEY =
	'tldraw-tldraw-2026-07-10/WyIyU3h6ZzhTZyIsWyIqLnRsZHJhdy5jb20iLCIqLnRsZHJhdy5kZXYiLCIqLnRsZHJhdy5jbHViIiwiKi50bGRyYXcud29ya2Vycy5kZXYiXSw5LCIyMDI2LTA3LTEwIl0.+21jrvz5ZFmIvvA/DusCcnFV6Ab1iQQYR+INTqw/i/MmZe/5I/lhdLtqm9nprkQ1MfWL2PeyBmQui1+rjoQS1w'

// Clean id-keyed snapshot shape produced by bin/clean-snapshots.ts:
//   { "<id>": { id, typeName, ... record fields ... } }
// `meta` and `lastChangedClock` are stripped; no `schema` field — we use the
// editor's own current schema at load time.
type Record_ = { id: string; typeName: string; [k: string]: unknown }
type CleanSnapshot = { [id: string]: Record_ }

interface RenderOpts {
	maxDim?: number
	padding?: number
	darkMode?: boolean
	background?: boolean
	pixelRatio?: number
}

interface RenderResult {
	dataUrl: string
	bounds: { x: number; y: number; w: number; h: number }
	pageId: string
}

interface BoundsInput {
	x: number
	y: number
	w: number
	h: number
}

declare global {
	interface Window {
		__tl?: Editor
		__tlReady?: Promise<Editor>
		__renderSnapshot?: (
			snap: CleanSnapshot,
			opts?: RenderOpts
		) => Promise<RenderResult | null>
		__prepareSnapshotAtBounds?: (
			snap: CleanSnapshot,
			bounds: BoundsInput
		) => Promise<{ pageId: string; shapeCount: number }>
	}
}

let resolveReady: (e: Editor) => void
window.__tlReady = new Promise<Editor>((r) => {
	resolveReady = r
})

function loadSnapshotIntoEditor(editor: Editor, snap: CleanSnapshot) {
	const store: Record<string, unknown> = {}
	for (const rec of Object.values(snap)) {
		if (!KEEP_TYPES.has(rec.typeName)) continue
		// Rewrite asset URLs from tldrawusercontent.com to our Vite proxy so
		// toImage() can fetch+inline them without CORS errors.
		if (rec.typeName === 'asset' && rec.props) {
			const p = rec.props as { src?: unknown }
			if (typeof p.src === 'string') {
				p.src = p.src.replace(
					'https://tldrawusercontent.com/',
					`${window.location.origin}/tldrawusercontent/`
				)
			}
		}
		store[rec.id] = rec
	}
	// We don't store the original schema, but since our snapshots come from the
	// same tldraw version we're loading them into, the editor's current schema
	// is correct — no migration needed.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const schema = (editor.store.schema as any).serialize()
	editor.store.loadStoreSnapshot({ store: store as never, schema })
	const pages = editor.getPages()
	if (pages.length > 0) editor.setCurrentPage(pages[0].id)
}

function nextFrame() {
	return new Promise<void>((r) => requestAnimationFrame(() => r()))
}

function App() {
	return (
		<div style={{ position: 'fixed', inset: 0 }}>
			<Tldraw
				hideUi
				licenseKey={TLDRAW_LICENSE_KEY}
				onMount={(editor) => {
					window.__tl = editor

					window.__renderSnapshot = async (snap, opts = {}) => {
						loadSnapshotIntoEditor(editor, snap)
						const shapeIds = [...editor.getCurrentPageShapeIds()]
						if (shapeIds.length === 0) return null
						// Fit content to a target max dimension so wide-world snapshots don't
						// explode to 16k×10k PNGs. scale in toImage() multiplies world units
						// straight to pixels (times pixelRatio), so scale = targetMax / maxBound.
						const maxDim = opts.maxDim ?? 1600
						const padding = opts.padding ?? 32
						const boxes = shapeIds
							.map((id) => editor.getShapePageBounds(id))
							.filter((b): b is Box => !!b)
						const bbox = boxes.length > 0 ? Box.Common(boxes) : new Box(0, 0, 1, 1)
						const content = Math.max(bbox.w + padding * 2, bbox.h + padding * 2)
						const scale = Math.min(1, maxDim / content)
						const { blob } = await editor.toImage(shapeIds, {
							format: 'png',
							background: opts.background ?? true,
							darkMode: opts.darkMode ?? false,
							scale,
							padding,
							pixelRatio: opts.pixelRatio ?? 1,
						})
						return {
							dataUrl: await FileHelpers.blobToDataUrl(blob),
							bounds: {
								x: Math.round(bbox.x - padding),
								y: Math.round(bbox.y - padding),
								w: Math.round(bbox.w + padding * 2),
								h: Math.round(bbox.h + padding * 2),
							},
							pageId: editor.getCurrentPageId(),
						}
					}

					window.__prepareSnapshotAtBounds = async (snap, bounds) => {
						loadSnapshotIntoEditor(editor, snap)
						// Ensure the editor has laid out at the page's current viewport size
						// before computing the zoom — otherwise zoomToBounds fits to a stale rect.
						await nextFrame()
						editor.zoomToBounds(new Box(bounds.x, bounds.y, bounds.w, bounds.h), {
							inset: 0,
							animation: { duration: 0 },
						})
						// Two frames: one for the camera update, one for React/DOM to settle.
						await nextFrame()
						await nextFrame()
						return {
							pageId: editor.getCurrentPageId(),
							shapeCount: editor.getCurrentPageShapeIds().size,
						}
					}

					resolveReady(editor)
				}}
			/>
		</div>
	)
}

const root = document.getElementById('root')
if (!root) throw new Error('#root missing')
createRoot(root).render(<App />)
