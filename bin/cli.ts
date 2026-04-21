#!/usr/bin/env tsx
/**
 * Room-history-auditor CLI.
 *
 * Commands:
 *   snapshot    Reconstruct a full RoomSnapshot JSON from the diff chain.
 *   screenshot  Render a PNG for a snapshot — auto-fit bounds by default,
 *               or a specific world-space box with --bounds.
 *
 * Usage:
 *   cli snapshot   --room <id> --ts <ts> [--out <path>] [--data <path>]
 *   cli screenshot --room <id> --ts <ts> [--out <path>] [--data <path>]
 *                  [--bounds <x,y,w,h>] [--max-dim <N>]
 *
 * --ts accepts the snapshot timestamp as it appears in the filenames
 * (':' replaced with '-'), e.g. 2026-04-03T11-02-58.537Z. Omit --ts to use
 * the latest snapshot.
 *
 * --out defaults to:
 *   snapshot    stdout
 *   screenshot  <data>/<room>/screenshots/<ts>__x_y_w_h.png
 */

import { spawn } from 'child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { chromium, type Page } from 'playwright'
import { setTimeout as sleep } from 'timers/promises'
import { fileURLToPath } from 'url'

interface RawDocument {
	state: { id: string; [k: string]: unknown }
	lastChangedClock: number
}

interface Diff {
	ts: string
	prev: string | null
	clock: number
	documentClock: number
	tombstoneHistoryStartsAtClock: number
	schema: unknown
	documentsAdded: RawDocument[]
	documentsModified: RawDocument[]
	documentsRemoved: string[]
	tombstonesAdded: Record<string, number>
	tombstonesRemoved: string[]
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
  cli snapshot   --room <id> [--ts <ts>] [--out <path>] [--data <path>]
  cli screenshot --room <id> [--ts <ts>] [--out <path>] [--data <path>]
                 [--bounds <x,y,w,h>] [--max-dim <N>]`
	)
	process.exit(2)
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
	const out: Record<string, string | boolean> = {}
	for (const arg of argv) {
		if (!arg.startsWith('--')) {
			console.error(`unexpected positional: ${arg}`)
			usage()
		}
		const eq = arg.indexOf('=')
		const key = (eq < 0 ? arg : arg.slice(0, eq)).slice(2)
		const val = eq < 0 ? true : arg.slice(eq + 1)
		out[key] = val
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

function listDiffs(diffsDir: string): string[] {
	return readdirSync(diffsDir)
		.filter((f) => f.endsWith('.json'))
		.sort()
}

function reconstructSnapshot(diffsDir: string, targetTs?: string) {
	const all = listDiffs(diffsDir)
	if (all.length === 0) throw new Error(`no diffs in ${diffsDir}`)
	const targetFile = targetTs ? `${targetTs}.json` : all[all.length - 1]
	const cut = all.indexOf(targetFile)
	if (cut < 0) throw new Error(`no diff matching ${targetFile} in ${diffsDir}`)

	const docs = new Map<string, RawDocument>()
	const tombstones: Record<string, number> = {}
	let clock = 0
	let documentClock = 0
	let tombstoneHistoryStartsAtClock = 0
	let schema: unknown = null

	for (let i = 0; i <= cut; i++) {
		const diff: Diff = JSON.parse(readFileSync(join(diffsDir, all[i]), 'utf8'))
		for (const d of diff.documentsAdded) docs.set(d.state.id, d)
		for (const d of diff.documentsModified) docs.set(d.state.id, d)
		for (const id of diff.documentsRemoved) docs.delete(id)
		for (const id in diff.tombstonesAdded) tombstones[id] = diff.tombstonesAdded[id]
		for (const id of diff.tombstonesRemoved) delete tombstones[id]
		clock = diff.clock
		documentClock = diff.documentClock
		tombstoneHistoryStartsAtClock = diff.tombstoneHistoryStartsAtClock
		schema = diff.schema
	}

	return {
		snapshot: {
			clock,
			documentClock,
			tombstones,
			tombstoneHistoryStartsAtClock,
			schema,
			documents: [...docs.values()],
		},
		appliedDiffs: cut + 1,
		ts: all[cut].slice(0, -'.json'.length),
	}
}

function cmdSnapshot(args: Record<string, string | boolean>) {
	const room = requireArg(args, 'room')
	const data = (args.data as string | undefined) ?? DATA_DEFAULT
	const ts = args.ts as string | undefined
	const out = args.out as string | undefined

	const diffsDir = join(data, room, 'diffs')
	const { snapshot, appliedDiffs, ts: resolvedTs } = reconstructSnapshot(diffsDir, ts)
	const body = JSON.stringify(snapshot)

	if (out) {
		mkdirSync(dirname(out), { recursive: true })
		writeFileSync(out, body)
		console.error(
			`wrote ${out} — ts=${resolvedTs}, applied ${appliedDiffs} diffs, ${snapshot.documents.length} documents`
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
	const tsArg = args.ts as string | undefined
	const boundsArg = args.bounds as string | undefined

	const snapshotsDir = join(data, room, 'snapshots')
	const all = readdirSync(snapshotsDir)
		.filter((f) => f.endsWith('.json'))
		.sort()
	const targetFile = tsArg ? `${tsArg}.json` : all[all.length - 1]
	if (!all.includes(targetFile)) {
		console.error(`snapshot not found: ${targetFile}`)
		process.exit(1)
	}
	const ts = targetFile.slice(0, -'.json'.length)
	const snap = JSON.parse(readFileSync(join(snapshotsDir, targetFile), 'utf8'))

	const outDir = join(data, room, 'screenshots')

	if (boundsArg) {
		const bounds = parseBounds(boundsArg)
		const aspect = bounds.h / bounds.w
		const viewportW = Math.round(maxDim)
		const viewportH = Math.max(1, Math.round(maxDim * aspect))
		const defaultOut = join(
			outDir,
			`${ts}__x${bounds.x}_y${bounds.y}_w${bounds.w}_h${bounds.h}.png`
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
		console.error(`wrote ${out} — ts=${ts}, bounds=${bounds.x},${bounds.y},${bounds.w},${bounds.h}, viewport=${viewportW}×${viewportH}`)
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
		`${ts}__x${bounds.x}_y${bounds.y}_w${bounds.w}_h${bounds.h}.png`
	)
	const out = (args.out as string | undefined) ?? defaultOut
	mkdirSync(dirname(out), { recursive: true })
	writeFileSync(out, bytes)
	console.error(`wrote ${out} — ts=${ts}, bounds=${bounds.x},${bounds.y},${bounds.w},${bounds.h}`)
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
