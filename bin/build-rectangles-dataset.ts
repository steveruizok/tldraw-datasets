#!/usr/bin/env tsx
/**
 * Build a synthetic screenshot dataset for locating tldraw geo rectangles.
 *
 * The output is intentionally simple:
 *   <out>/images/<id>.png      rendered tldraw screenshot
 *   <out>/snapshots/<id>.json  clean id-keyed tldraw snapshot used to render it
 *   <out>/labels.jsonl         one manifest row per image
 *   <out>/metadata.json        generation settings and label schema notes
 *
 * Coordinates in `shapes[].bbox` are page/world units relative to `origin`.
 * Coordinates in `shapes[].screen_bbox` are pixels, computed from origin+scale.
 */

import { spawn } from 'child_process'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname, join, relative } from 'path'
import { chromium, type Page } from 'playwright'
import { setTimeout as sleep } from 'timers/promises'
import { fileURLToPath } from 'url'

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
type Record_ = { id: string; typeName: string; [k: string]: Json }
type Snapshot = Record<string, Record_>

interface Bounds {
	x: number
	y: number
	w: number
	h: number
}

interface RectLabel {
	id: string
	type: 'geo'
	geo: 'rectangle'
	x: number
	y: number
	w: number
	h: number
	rotation: 0
	fill: 'none'
	color: string
	dash: string
	size: string
	z: number
	bbox: Bounds
	screen_bbox: Bounds
}

interface Example {
	id: string
	image: string
	snapshot: string
	pageBounds: Bounds
	origin: { x: number; y: number }
	viewport: { w: number; h: number }
	scale: number
	scaleX: number
	scaleY: number
	shapeCount: number
	shapes: RectLabel[]
}

interface Args {
	out: string
	count: number
	seed: number
	pageWidth: number
	pageHeight: number
	scale: number
	minRects: number
	maxRects: number
	minSize: number
	maxSize: number
	overlapRate: number
	color: string
	dash: string
	size: string
}

declare const window: {
	__prepareSnapshotAtBounds: (
		snap: unknown,
		bounds: Bounds
	) => Promise<{ pageId: string; shapeCount: number }>
}

const RENDERER_URL = 'http://127.0.0.1:5179/'
const HERE = dirname(fileURLToPath(import.meta.url))

function usage(): never {
	console.error(
		`usage:
  yarn build-rectangles-dataset [--out=<path>] [--count=N] [--seed=N]
                                [--page-width=N] [--page-height=N] [--scale=N]
                                [--min-rects=N] [--max-rects=N]
                                [--min-size=N] [--max-size=N]
                                [--overlap-rate=0..1]
                                [--color=black] [--dash=draw] [--size=m]`
	)
	process.exit(2)
}

function parsePositiveNumber(raw: string, name: string): number {
	const value = Number(raw)
	if (!Number.isFinite(value) || value <= 0) {
		throw new Error(`--${name} must be a positive number`)
	}
	return value
}

function parseNonNegativeInteger(raw: string, name: string): number {
	const value = Number(raw)
	if (!Number.isInteger(value) || value < 0) {
		throw new Error(`--${name} must be a non-negative integer`)
	}
	return value
}

function parseRate(raw: string): number {
	const value = Number(raw)
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		throw new Error('--overlap-rate must be between 0 and 1')
	}
	return value
}

function parseArgs(): Args {
	const args: Args = {
		out: join(HERE, '..', 'data', 'synthetic-rectangles'),
		count: 100,
		seed: 1,
		pageWidth: 1024,
		pageHeight: 768,
		scale: 1,
		minRects: 1,
		maxRects: 10,
		minSize: 24,
		maxSize: 320,
		overlapRate: 0.35,
		color: 'black',
		dash: 'draw',
		size: 'm',
	}

	for (const arg of process.argv.slice(2)) {
		if (arg === '--help' || arg === '-h') usage()
		const eq = arg.indexOf('=')
		if (!arg.startsWith('--') || eq < 0) {
			console.error(`unknown arg: ${arg}`)
			usage()
		}
		const key = arg.slice(2, eq)
		const value = arg.slice(eq + 1)
		switch (key) {
			case 'out':
				args.out = value
				break
			case 'count':
				args.count = parseNonNegativeInteger(value, key)
				break
			case 'seed':
				args.seed = parseNonNegativeInteger(value, key)
				break
			case 'page-width':
				args.pageWidth = parsePositiveNumber(value, key)
				break
			case 'page-height':
				args.pageHeight = parsePositiveNumber(value, key)
				break
			case 'scale':
				args.scale = parsePositiveNumber(value, key)
				break
			case 'min-rects':
				args.minRects = parseNonNegativeInteger(value, key)
				break
			case 'max-rects':
				args.maxRects = parseNonNegativeInteger(value, key)
				break
			case 'min-size':
				args.minSize = parsePositiveNumber(value, key)
				break
			case 'max-size':
				args.maxSize = parsePositiveNumber(value, key)
				break
			case 'overlap-rate':
				args.overlapRate = parseRate(value)
				break
			case 'color':
				args.color = value
				break
			case 'dash':
				args.dash = value
				break
			case 'size':
				args.size = value
				break
			default:
				console.error(`unknown arg: ${arg}`)
				usage()
		}
	}

	if (args.minRects > args.maxRects) {
		throw new Error('--min-rects must be <= --max-rects')
	}
	if (args.minRects < 1 || args.maxRects < 1) {
		throw new Error('--min-rects and --max-rects must be at least 1')
	}
	if (args.maxRects > 10) {
		throw new Error('--max-rects is capped at 10 for this first dataset')
	}
	if (args.minSize > args.maxSize) {
		throw new Error('--min-size must be <= --max-size')
	}
	if (args.minSize > args.pageWidth || args.minSize > args.pageHeight) {
		throw new Error('--min-size must fit inside the page bounds')
	}
	if (Math.round(args.pageWidth * args.scale) < 1 || Math.round(args.pageHeight * args.scale) < 1) {
		throw new Error('page size times scale must produce a non-empty viewport')
	}

	return args
}

function mulberry32(seed: number): () => number {
	let t = seed >>> 0
	return () => {
		t += 0x6d2b79f5
		let r = Math.imul(t ^ (t >>> 15), 1 | t)
		r ^= r + Math.imul(r ^ (r >>> 7), 61 | r)
		return ((r ^ (r >>> 14)) >>> 0) / 4294967296
	}
}

function randomInt(rng: () => number, min: number, max: number): number {
	return Math.floor(min + rng() * (max - min + 1))
}

function randomFloat(rng: () => number, min: number, max: number): number {
	return min + rng() * (max - min)
}

function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n))
}

function round(n: number): number {
	return Math.round(n * 1000) / 1000
}

function baseSnapshot(): Snapshot {
	return {
		'page:page': {
			id: 'page:page',
			name: 'Page 1',
			index: 'a1',
			meta: {},
			typeName: 'page',
		},
		'document:document': {
			gridSize: 10,
			name: 'synthetic rectangles',
			id: 'document:document',
			meta: {},
			typeName: 'document',
		},
	}
}

function emptyRichText(): Record<string, Json> {
	return {
		type: 'doc',
		content: [{ type: 'paragraph' }],
	}
}

function shapeIndex(i: number): string {
	const indexes = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'aA']
	const index = indexes[i]
	if (!index) throw new Error(`no index key for shape ${i}`)
	return index
}

function makeRectangleShape(label: RectLabel): Record_ {
	return {
		x: label.x,
		y: label.y,
		rotation: 0,
		isLocked: false,
		opacity: 1,
		id: label.id,
		meta: {},
		type: 'geo',
		props: {
			w: label.w,
			h: label.h,
			geo: 'rectangle',
			dash: label.dash,
			growY: 0,
			url: '',
			scale: 1,
			color: label.color,
			labelColor: 'black',
			fill: 'none',
			size: label.size,
			font: 'draw',
			align: 'middle',
			verticalAlign: 'middle',
			richText: emptyRichText(),
		},
		parentId: 'page:page',
		index: shapeIndex(label.z),
		typeName: 'shape',
	}
}

function sampleRect(
	rng: () => number,
	args: Args,
	pageBounds: Bounds,
	existing: Bounds[]
): Bounds {
	const maxW = Math.min(args.maxSize, pageBounds.w)
	const maxH = Math.min(args.maxSize, pageBounds.h)
	let w = randomFloat(rng, args.minSize, maxW)
	let h = randomFloat(rng, args.minSize, maxH)

	// Add some skinny and wide cases without changing the first-shape contract.
	if (rng() < 0.18) {
		w = randomFloat(rng, args.minSize, Math.min(maxW, Math.max(args.minSize, h * 0.6)))
	}
	if (rng() < 0.18) {
		h = randomFloat(rng, args.minSize, Math.min(maxH, Math.max(args.minSize, w * 0.6)))
	}

	let x: number
	let y: number
	const shouldOverlap = existing.length > 0 && rng() < args.overlapRate
	if (shouldOverlap) {
		const anchor = existing[randomInt(rng, 0, existing.length - 1)]
		x = randomFloat(rng, anchor.x - w * 0.45, anchor.x + anchor.w * 0.8)
		y = randomFloat(rng, anchor.y - h * 0.45, anchor.y + anchor.h * 0.8)
	} else {
		x = randomFloat(rng, pageBounds.x, pageBounds.x + pageBounds.w - w)
		y = randomFloat(rng, pageBounds.y, pageBounds.y + pageBounds.h - h)
	}

	x = clamp(x, pageBounds.x, pageBounds.x + pageBounds.w - w)
	y = clamp(y, pageBounds.y, pageBounds.y + pageBounds.h - h)

	return {
		x: round(x),
		y: round(y),
		w: round(w),
		h: round(h),
	}
}

function makeExample(id: string, rng: () => number, args: Args): { snapshot: Snapshot; label: Example } {
	const pageBounds = { x: 0, y: 0, w: args.pageWidth, h: args.pageHeight }
	const viewport = {
		w: Math.max(1, Math.round(pageBounds.w * args.scale)),
		h: Math.max(1, Math.round(pageBounds.h * args.scale)),
	}
	const scaleX = viewport.w / pageBounds.w
	const scaleY = viewport.h / pageBounds.h
	const scale = scaleX === scaleY ? scaleX : args.scale
	const shapeCount = randomInt(rng, args.minRects, args.maxRects)
	const snapshot = baseSnapshot()
	const shapes: RectLabel[] = []

	for (let i = 0; i < shapeCount; i++) {
		const bbox = sampleRect(
			rng,
			args,
			pageBounds,
			shapes.map((shape) => shape.bbox)
		)
		const label: RectLabel = {
			id: `shape:rect_${id}_${String(i).padStart(2, '0')}`,
			type: 'geo',
			geo: 'rectangle',
			x: bbox.x,
			y: bbox.y,
			w: bbox.w,
			h: bbox.h,
			rotation: 0,
			fill: 'none',
			color: args.color,
			dash: args.dash,
			size: args.size,
			z: i,
			bbox: {
				x: round(bbox.x - pageBounds.x),
				y: round(bbox.y - pageBounds.y),
				w: bbox.w,
				h: bbox.h,
			},
			screen_bbox: {
				x: round((bbox.x - pageBounds.x) * scaleX),
				y: round((bbox.y - pageBounds.y) * scaleY),
				w: round(bbox.w * scaleX),
				h: round(bbox.h * scaleY),
			},
		}
		shapes.push(label)
		snapshot[label.id] = makeRectangleShape(label)
	}

	return {
		snapshot,
		label: {
			id,
			image: `images/${id}.png`,
			snapshot: `snapshots/${id}.json`,
			pageBounds,
			origin: { x: pageBounds.x, y: pageBounds.y },
			viewport,
			scale,
			scaleX,
			scaleY,
			shapeCount,
			shapes,
		},
	}
}

async function waitForServer(url: string, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url)
			if (res.ok) return
		} catch {
			// not ready
		}
		await sleep(250)
	}
	throw new Error(`vite did not respond at ${url} within ${timeoutMs}ms`)
}

async function withRenderer<T>(fn: (page: Page) => Promise<T>): Promise<T> {
	const viteCwd = join(HERE, '..')
	const vite = spawn('yarn', ['renderer:dev'], {
		cwd: viteCwd,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, FORCE_COLOR: '0' },
	})
	vite.stdout.on('data', (b) => process.stderr.write(`[vite] ${b}`))
	vite.stderr.on('data', (b) => process.stderr.write(`[vite] ${b}`))
	const killVite = () => {
		if (!vite.killed) vite.kill('SIGTERM')
	}
	process.on('exit', killVite)
	process.on('SIGINT', () => {
		killVite()
		process.exit(130)
	})

	try {
		await waitForServer(RENDERER_URL)
		const browser = await chromium.launch()
		try {
			const page = await browser.newPage()
			page.on('pageerror', (err) => console.error('[page]', err.message))
			await page.goto(RENDERER_URL, { waitUntil: 'networkidle' })
			await page.waitForFunction(
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				() => !!(window as any).__tl,
				null,
				{ timeout: 30_000 }
			)
			return await fn(page)
		} finally {
			await browser.close()
		}
	} finally {
		killVite()
	}
}

async function renderExample(page: Page, snapshot: Snapshot, label: Example, outPath: string) {
	await page.setViewportSize({ width: label.viewport.w, height: label.viewport.h })
	await page.evaluate(
		async (arg: { snap: unknown; bounds: Bounds }) => {
			await window.__prepareSnapshotAtBounds(arg.snap, arg.bounds)
		},
		{ snap: snapshot as unknown, bounds: label.pageBounds }
	)
	const png = await page.screenshot({ type: 'png' })
	writeFileSync(outPath, png)
}

async function main() {
	const args = parseArgs()
	const outDir = args.out
	const imagesDir = join(outDir, 'images')
	const snapshotsDir = join(outDir, 'snapshots')
	const labelsPath = join(outDir, 'labels.jsonl')
	const metadataPath = join(outDir, 'metadata.json')
	mkdirSync(imagesDir, { recursive: true })
	mkdirSync(snapshotsDir, { recursive: true })

	const rng = mulberry32(args.seed)
	const rows: string[] = []

	await withRenderer(async (page) => {
		const t0 = Date.now()
		for (let i = 0; i < args.count; i++) {
			const id = String(i).padStart(6, '0')
			const { snapshot, label } = makeExample(id, rng, args)
			const imagePath = join(outDir, label.image)
			const snapshotPath = join(outDir, label.snapshot)
			writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2))
			await renderExample(page, snapshot, label, imagePath)
			rows.push(JSON.stringify(label))

			if ((i + 1) % 25 === 0 || i === args.count - 1) {
				const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
				console.log(`  ${i + 1}/${args.count} examples rendered  elapsed=${elapsed}s`)
			}
		}
	})

	writeFileSync(labelsPath, `${rows.join('\n')}${rows.length > 0 ? '\n' : ''}`)
	writeFileSync(
		metadataPath,
		JSON.stringify(
			{
				kind: 'synthetic-tldraw-rectangles',
				count: args.count,
				seed: args.seed,
				pageBounds: { x: 0, y: 0, w: args.pageWidth, h: args.pageHeight },
				scale: args.scale,
				minRects: args.minRects,
				maxRects: args.maxRects,
				minSize: args.minSize,
				maxSize: args.maxSize,
				overlapRate: args.overlapRate,
				style: { fill: 'none', color: args.color, dash: args.dash, size: args.size },
				labels: {
					origin: 'Top-left page/world coordinate represented by screenshot pixel 0,0.',
					scale: 'Screen pixels per page/world unit. scaleX/scaleY are exact after viewport rounding.',
					bbox: 'Rectangle bounds in page/world units relative to origin.',
					screen_bbox: 'Rectangle bounds in screenshot pixels.',
					z: 'Sibling draw order, low to high.',
				},
			},
			null,
			2
		)
	)

	console.log(`wrote ${relative(process.cwd(), outDir)} (${args.count} examples)`)
	console.log(`labels: ${relative(process.cwd(), labelsPath)}`)
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
