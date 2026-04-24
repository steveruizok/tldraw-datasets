#!/usr/bin/env tsx
/**
 * Render a PNG per snapshot by driving the local renderer app with Playwright.
 *
 * Iterates <data>/<roomId>/snapshots/*.json (files are named
 * <6-digit-index>_<ts>.json so lex sort = chronological), and for each writes
 * <data>/<roomId>/screenshots/<index>_<ts>__x<X>_y<Y>_w<W>_h<H>.png — the
 * world-space bbox is encoded in the suffix. Snapshots with nothing to draw
 * get a zero-byte <index>_<ts>.empty sentinel.
 *
 * Optimization: if <data>/<roomId>/diffs/<base>.json has empty
 * added/updated/removed (no semantic change from the previous snapshot), the
 * previous PNG is copied instead of re-rendering. Disable with
 * --no-skip-empty-diffs.
 *
 * Usage:
 *   tsx bin/render-screenshots.ts --room=<roomId> [--data=<path>] [--limit=N]
 *       [--from=<base>] [--skip-existing] [--no-skip-empty-diffs]
 *   (--from matches files whose base name starts with <base>, so either the
 *   6-digit index prefix or the full <index>_<ts> base works.)
 */

import { spawn } from 'child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { chromium } from 'playwright'
import { setTimeout as sleep } from 'timers/promises'
import { fileURLToPath } from 'url'

interface Args {
	room: string
	data: string
	limit: number
	from: string | null
	skipExisting: boolean
	skipEmptyDiffs: boolean
}

function parseArgs(): Args {
	const here = dirname(fileURLToPath(import.meta.url))
	const args: Args = {
		room: '',
		data: join(here, '..', 'data'),
		limit: Infinity,
		from: null,
		skipExisting: false,
		skipEmptyDiffs: true,
	}
	for (const arg of process.argv.slice(2)) {
		if (arg.startsWith('--room=')) args.room = arg.slice('--room='.length)
		else if (arg.startsWith('--data=')) args.data = arg.slice('--data='.length)
		else if (arg.startsWith('--limit=')) args.limit = Number(arg.slice('--limit='.length))
		else if (arg.startsWith('--from=')) args.from = arg.slice('--from='.length)
		else if (arg === '--skip-existing') args.skipExisting = true
		else if (arg === '--no-skip-empty-diffs') args.skipEmptyDiffs = false
		else {
			console.error(`unknown arg: ${arg}`)
			process.exit(1)
		}
	}
	if (!args.room) {
		console.error('--room=<roomId> required')
		process.exit(1)
	}
	return args
}

const RENDERER_URL = 'http://127.0.0.1:5179/'

async function waitForServer(url: string, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url)
			if (res.ok) return
		} catch {
			// not ready yet
		}
		await sleep(250)
	}
	throw new Error(`vite did not respond at ${url} within ${timeoutMs}ms`)
}

function diffIsEmpty(diffPath: string): boolean {
	const d = JSON.parse(readFileSync(diffPath, 'utf8'))
	return (
		(d.added?.length ?? 0) === 0 &&
		(d.updated?.length ?? 0) === 0 &&
		(d.removed?.length ?? 0) === 0
	)
}

function dataUrlToBytes(dataUrl: string): Buffer {
	const comma = dataUrl.indexOf(',')
	if (comma < 0) throw new Error('not a data URL')
	return Buffer.from(dataUrl.slice(comma + 1), 'base64')
}

interface Bounds {
	x: number
	y: number
	w: number
	h: number
}

// Minimal type for the browser-side entry point — page.evaluate runs in the
// Chromium page, but the surrounding code typechecks under node types.
declare const window: {
	__renderSnapshot: (
		snap: unknown
	) => Promise<{ dataUrl: string; bounds: Bounds; pageId: string } | null>
}

function outFilename(ts: string, bounds: Bounds): string {
	return `${ts}__x${bounds.x}_y${bounds.y}_w${bounds.w}_h${bounds.h}.png`
}

// Find any existing screenshot file for a given timestamp, regardless of bounds
// suffix. Lets us avoid re-rendering + reuse the previous PNG for empty diffs.
function findExistingForTs(outDir: string, ts: string): string | null {
	const prefix = `${ts}__`
	for (const name of readdirSync(outDir)) {
		if (name.startsWith(prefix) && name.endsWith('.png')) return join(outDir, name)
	}
	return null
}

function boundsFromName(name: string): Bounds | null {
	// <ts>__x<X>_y<Y>_w<W>_h<H>.png
	const m = name.match(/__x(-?\d+)_y(-?\d+)_w(-?\d+)_h(-?\d+)\.png$/)
	if (!m) return null
	return { x: +m[1], y: +m[2], w: +m[3], h: +m[4] }
}

async function main() {
	const args = parseArgs()
	const here = dirname(fileURLToPath(import.meta.url))
	const roomDir = join(args.data, args.room)
	const snapshotsDir = join(roomDir, 'snapshots')
	const diffsDir = join(roomDir, 'diffs')
	const outDir = join(roomDir, 'screenshots')
	mkdirSync(outDir, { recursive: true })

	const all = readdirSync(snapshotsDir)
		.filter((f) => f.endsWith('.json'))
		.sort()
	const startIdx = args.from ? all.indexOf(`${args.from}.json`) : 0
	if (startIdx < 0) {
		console.error(`--from=${args.from} not found`)
		process.exit(1)
	}
	const work = all.slice(startIdx, startIdx + args.limit)
	console.log(`[plan] ${work.length} snapshots (${startIdx}..${startIdx + work.length - 1} of ${all.length})`)

	const viteCwd = join(here, '..')
	console.log('[vite] spawning...')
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

	await waitForServer(RENDERER_URL)
	console.log('[vite] ready')

	const browser = await chromium.launch()
	const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
	page.on('console', (msg) => {
		if (msg.type() === 'error') console.error('[page error]', msg.text())
	})
	page.on('pageerror', (err) => console.error('[page pageerror]', err.message))

	try {
		await page.goto(RENDERER_URL, { waitUntil: 'networkidle' })
		await page.waitForFunction(
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			() => !!(window as any).__tl,
			null,
			{ timeout: 30_000 }
		)

		const t0 = Date.now()
		let rendered = 0
		let copied = 0
		let skippedExisting = 0
		let empty = 0
		let prevOutPath: string | null = null

		for (let i = 0; i < work.length; i++) {
			const file = work[i]
			const ts = file.slice(0, -'.json'.length)
			const diffPath = join(diffsDir, file)

			const existing = findExistingForTs(outDir, ts)
			if (args.skipExisting && existing) {
				skippedExisting++
				prevOutPath = existing
				continue
			}

			const isEmpty = args.skipEmptyDiffs && existsSync(diffPath) && diffIsEmpty(diffPath)
			if (isEmpty && prevOutPath && existsSync(prevOutPath)) {
				const b = boundsFromName(prevOutPath)
				if (b) {
					const newPath = join(outDir, outFilename(ts, b))
					copyFileSync(prevOutPath, newPath)
					prevOutPath = newPath
					empty++
					copied++
					continue
				}
			}

			const snap = JSON.parse(readFileSync(join(snapshotsDir, file), 'utf8'))
			const result: { dataUrl: string; bounds: Bounds; pageId: string } | null =
				await page.evaluate(async (s) => window.__renderSnapshot!(s), snap)

			if (result) {
				const outPath = join(outDir, outFilename(ts, result.bounds))
				writeFileSync(outPath, dataUrlToBytes(result.dataUrl))
				prevOutPath = outPath
				rendered++
			} else {
				// empty-store snapshot (e.g. the very first pristine snapshot) — nothing to draw
				writeFileSync(join(outDir, `${ts}.empty`), '')
			}

			if ((i + 1) % 25 === 0 || i === work.length - 1) {
				const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
				console.log(
					`  ${i + 1}/${work.length}  rendered=${rendered} copied=${copied} (empty=${empty}) skippedExisting=${skippedExisting}  elapsed=${elapsed}s`
				)
			}
		}

		console.log(`done: ${rendered} rendered, ${copied} copied (of which ${empty} empty-diffs), ${skippedExisting} pre-existing`)
	} finally {
		await browser.close()
		killVite()
	}
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
