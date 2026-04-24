#!/usr/bin/env tsx
/**
 * Room-history-auditor CLI.
 *
 * Commands:
 *   snapshot    Reconstruct a clean id-keyed snapshot at a given frame by
 *               loading the closest preceding keyframe and forward-applying
 *               diffs (deep-merge for `updated`, assign for `added`, delete
 *               for `removed`).
 *   screenshot  Render a PNG for a snapshot — auto-fit bounds by default,
 *               or a specific world-space box with --bounds.
 *
 * Usage:
 *   cli snapshot   --room <id> [--frame <N> | --ts <ts>] [--out <path>] [--data <path>]
 *   cli screenshot --room <id> [--frame <N> | --ts <ts>] [--out <path>] [--data <path>]
 *                  [--bounds <x,y,w,h>] [--max-dim <N>]
 *
 * Frame selection:
 *   --frame <N>   numeric index (any digit count, zero-padded to 6 internally)
 *   --ts <ts>     timestamp substring, e.g. 2026-04-03T11-02-58.537Z
 *   (neither)     latest snapshot
 *
 * --out defaults to:
 *   snapshot    stdout
 *   screenshot  <data>/<room>/screenshots/<base>__x_y_w_h.png
 */

import { spawn } from 'child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { chromium, type Page } from 'playwright'
import { setTimeout as sleep } from 'timers/promises'
import { fileURLToPath } from 'url'

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
type Record_ = { [k: string]: Json }
type Snapshot = { [id: string]: Record_ }

interface Diff {
	added: Record_[]
	updated: Record_[]
	removed: string[]
}

interface Bounds {
	x: number
	y: number
	w: number
	h: number
}

// Browser-side handles — declared for tsc under node types. Resolved inside
// page.evaluate() callbacks that run in the Chromium page context.
declare const window: {
	__renderSnapshot: (
		snap: unknown
	) => Promise<{ dataUrl: string; bounds: Bounds; pageId: string } | null>
	__prepareSnapshotAtBounds: (
		snap: unknown,
		bounds: Bounds
	) => Promise<{ pageId: string; shapeCount: number }>
}

const RENDERER_URL = 'http://127.0.0.1:5179/'
const HERE = dirname(fileURLToPath(import.meta.url))
const DATA_DEFAULT = join(HERE, '..', 'data')

// ─── arg parsing ──────────────────────────────────────────────────────────

function usage(): never {
	console.error(
		`usage:
  cli snapshot   --room <id> [--frame <N> | --ts <ts>] [--out <path>] [--data <path>]
  cli screenshot --room <id> [--frame <N> | --ts <ts>] [--out <path>] [--data <path>]
                 [--bounds <x,y,w,h>] [--max-dim <N>]`
	)
	process.exit(2)
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
	const out: Record<string, string | boolean> = {}
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (!arg.startsWith('--')) {
			console.error(`unexpected positional: ${arg}`)
			usage()
		}
		const eq = arg.indexOf('=')
		if (eq >= 0) {
			out[arg.slice(2, eq)] = arg.slice(eq + 1)
			continue
		}
		const key = arg.slice(2)
		const next = argv[i + 1]
		if (next !== undefined && !next.startsWith('--')) {
			out[key] = next
			i++
		} else {
			out[key] = true
		}
	}
	return out
}

function requireArg(args: Record<string, string | boolean>, name: string): string {
	const v = args[name]
	if (typeof v !== 'string') {
		console.error(`--${name} is required`)
		usage()
	}
	return v
}

function parseBounds(s: string): Bounds {
	const parts = s.split(',').map((t) => Number(t.trim()))
	if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
		console.error(`--bounds must be "x,y,w,h" (got ${s})`)
		process.exit(2)
	}
	return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] }
}

// ─── snapshot (reconstruct) ──────────────────────────────────────────────

function isPlainObject(v: Json): v is Record_ {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Apply a diff-partial onto a record: deep-merge objects, replace leaves/arrays. */
function deepMerge(target: Record_, partial: Record_): Record_ {
	const out: Record_ = { ...target }
	for (const k of Object.keys(partial)) {
		const tv = target[k]
		const pv = partial[k]
		if (isPlainObject(tv) && isPlainObject(pv)) out[k] = deepMerge(tv, pv)
		else out[k] = pv
	}
	return out
}

function applyDiff(state: Snapshot, diff: Diff) {
	for (const rec of diff.added) state[rec.id as string] = rec
	for (const partial of diff.updated) {
		const id = partial.id as string
		const existing = state[id]
		if (existing) state[id] = deepMerge(existing, partial)
		else state[id] = partial
	}
	for (const id of diff.removed) delete state[id]
}

function listJson(dir: string): string[] {
	return readdirSync(dir)
		.filter((f) => f.endsWith('.json'))
		.sort()
}

function indexOf(file: string): number {
	const m = file.match(/^(\d+)_/)
	if (!m) throw new Error(`expected '<index>_<ts>.json', got ${file}`)
	return Number(m[1])
}

/**
 * Resolve the target diff filename from CLI args against a sorted file list.
 * --frame=<N>  → startsWith the zero-padded 6-digit prefix
 * --ts=<ts>    → includes the timestamp substring
 * neither      → the latest file
 */
function resolveTarget(all: string[], frame?: string, ts?: string): string {
	if (frame !== undefined) {
		const prefix = frame.padStart(6, '0')
		const hit = all.find((f) => f.startsWith(`${prefix}_`))
		if (!hit) throw new Error(`no file matching --frame=${frame} (looking for prefix ${prefix}_)`)
		return hit
	}
	if (ts !== undefined) {
		const hits = all.filter((f) => f.includes(ts))
		if (hits.length === 0) throw new Error(`no file matching --ts=${ts}`)
		if (hits.length > 1) throw new Error(`--ts=${ts} is ambiguous (${hits.length} matches)`)
		return hits[0]
	}
	return all[all.length - 1]
}

function reconstructFromKeyframe(
	keyframesDir: string,
	diffsDir: string,
	targetFile: string
): { snapshot: Snapshot; keyframeFile: string; applied: number } {
	const targetIdx = indexOf(targetFile)
	const keyframes = listJson(keyframesDir)
	let keyframeFile: string | null = null
	for (const kf of keyframes) {
		if (indexOf(kf) <= targetIdx) keyframeFile = kf
		else break
	}
	if (!keyframeFile) {
		throw new Error(
			`no keyframe at or before frame ${targetIdx} — expected at least one keyframe <= target`
		)
	}
	const state: Snapshot = JSON.parse(readFileSync(join(keyframesDir, keyframeFile), 'utf8'))
	const kfIdx = indexOf(keyframeFile)

	const diffs = listJson(diffsDir)
	let applied = 0
	for (const diffFile of diffs) {
		const idx = indexOf(diffFile)
		if (idx <= kfIdx) continue
		if (idx > targetIdx) break
		const diff: Diff = JSON.parse(readFileSync(join(diffsDir, diffFile), 'utf8'))
		applyDiff(state, diff)
		applied++
	}
	return { snapshot: state, keyframeFile, applied }
}

function cmdSnapshot(args: Record<string, string | boolean>) {
	const room = requireArg(args, 'room')
	const data = (args.data as string | undefined) ?? DATA_DEFAULT
	const frame = typeof args.frame === 'string' ? args.frame : undefined
	const ts = typeof args.ts === 'string' ? args.ts : undefined
	const out = args.out as string | undefined

	const diffsDir = join(data, room, 'diffs')
	const keyframesDir = join(data, room, 'keyframes')

	const diffs = listJson(diffsDir)
	if (diffs.length === 0) {
		console.error(`no diffs in ${diffsDir}`)
		process.exit(1)
	}
	const targetFile = resolveTarget(diffs, frame, ts)
	const { snapshot, keyframeFile, applied } = reconstructFromKeyframe(
		keyframesDir,
		diffsDir,
		targetFile
	)
	const body = JSON.stringify(snapshot, null, 2)

	if (out) {
		mkdirSync(dirname(out), { recursive: true })
		writeFileSync(out, body)
		console.error(
			`wrote ${out} — frame=${targetFile}, keyframe=${keyframeFile}, applied ${applied} diffs, ${Object.keys(snapshot).length} records`
		)
	} else {
		process.stdout.write(body)
	}
}

// ─── screenshot ──────────────────────────────────────────────────────────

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

function dataUrlToBytes(dataUrl: string): Buffer {
	const comma = dataUrl.indexOf(',')
	if (comma < 0) throw new Error('not a data URL')
	return Buffer.from(dataUrl.slice(comma + 1), 'base64')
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
			const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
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

async function cmdScreenshot(args: Record<string, string | boolean>) {
	const room = requireArg(args, 'room')
	const data = (args.data as string | undefined) ?? DATA_DEFAULT
	const maxDim = args['max-dim'] ? Number(args['max-dim']) : 1600
	const frameArg = typeof args.frame === 'string' ? args.frame : undefined
	const tsArg = typeof args.ts === 'string' ? args.ts : undefined
	const boundsArg = args.bounds as string | undefined

	const snapshotsDir = join(data, room, 'snapshots')
	const all = listJson(snapshotsDir)
	const targetFile = resolveTarget(all, frameArg, tsArg)
	const base = targetFile.slice(0, -'.json'.length)
	const snap = JSON.parse(readFileSync(join(snapshotsDir, targetFile), 'utf8'))

	const outDir = join(data, room, 'screenshots')

	if (boundsArg) {
		const bounds = parseBounds(boundsArg)
		const aspect = bounds.h / bounds.w
		const viewportW = Math.round(maxDim)
		const viewportH = Math.max(1, Math.round(maxDim * aspect))
		const defaultOut = join(
			outDir,
			`${base}__x${bounds.x}_y${bounds.y}_w${bounds.w}_h${bounds.h}.png`
		)
		const out = (args.out as string | undefined) ?? defaultOut

		const png = await withRenderer(async (page) => {
			await page.setViewportSize({ width: viewportW, height: viewportH })
			await page.evaluate(
				async ([s, b]) => {
					await window.__prepareSnapshotAtBounds(s, b as Bounds)
				},
				[snap, bounds] as const
			)
			return await page.screenshot({ type: 'png' })
		})
		mkdirSync(dirname(out), { recursive: true })
		writeFileSync(out, png)
		console.error(`wrote ${out} — base=${base}, bounds=${bounds.x},${bounds.y},${bounds.w},${bounds.h}, viewport=${viewportW}×${viewportH}`)
		return
	}

	// auto-bounds mode: use toImage(), filename carries computed bounds
	const { bytes, bounds } = await withRenderer(async (page) => {
		const result = await page.evaluate(async (s) => window.__renderSnapshot(s), snap)
		if (!result) throw new Error('snapshot has no shapes on the current page')
		return { bytes: dataUrlToBytes(result.dataUrl), bounds: result.bounds }
	})
	const defaultOut = join(
		outDir,
		`${base}__x${bounds.x}_y${bounds.y}_w${bounds.w}_h${bounds.h}.png`
	)
	const out = (args.out as string | undefined) ?? defaultOut
	mkdirSync(dirname(out), { recursive: true })
	writeFileSync(out, bytes)
	console.error(`wrote ${out} — base=${base}, bounds=${bounds.x},${bounds.y},${bounds.w},${bounds.h}`)
}

// ─── dispatch ─────────────────────────────────────────────────────────────

async function main() {
	const [command, ...rest] = process.argv.slice(2)
	if (!command) usage()
	const args = parseArgs(rest)
	switch (command) {
		case 'snapshot':
			cmdSnapshot(args)
			return
		case 'screenshot':
			await cmdScreenshot(args)
			return
		default:
			console.error(`unknown command: ${command}`)
			usage()
	}
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
