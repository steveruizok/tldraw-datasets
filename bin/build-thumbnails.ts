#!/usr/bin/env tsx
/**
 * Build square white-background thumbnails from rendered screenshots.
 *
 * For each file in <data>/<roomId>/screenshots/, produce
 * <data>/<roomId>/thumbnails/<ts>.png — an NxN PNG with the screenshot
 * scaled to fit and padded with white. `.empty` sentinels produce a plain
 * white NxN image.
 *
 * Requires ffmpeg on PATH.
 *
 * Usage:
 *   tsx bin/build-thumbnails.ts --room=<roomId> [--data=<path>] [--size=N]
 *       [--concurrency=N] [--skip-existing]
 */

import { execFile } from 'child_process'
import { existsSync, mkdirSync, readdirSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

interface Args {
	room: string
	data: string
	size: number
	concurrency: number
	skipExisting: boolean
}

function parseArgs(): Args {
	const here = dirname(fileURLToPath(import.meta.url))
	const args: Args = {
		room: '',
		data: join(here, '..', 'data'),
		size: 100,
		concurrency: 8,
		skipExisting: false,
	}
	for (const arg of process.argv.slice(2)) {
		if (arg.startsWith('--room=')) args.room = arg.slice('--room='.length)
		else if (arg.startsWith('--data=')) args.data = arg.slice('--data='.length)
		else if (arg.startsWith('--size=')) args.size = Number(arg.slice('--size='.length))
		else if (arg.startsWith('--concurrency=')) args.concurrency = Number(arg.slice('--concurrency='.length))
		else if (arg === '--skip-existing') args.skipExisting = true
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

interface Job {
	ts: string
	outPath: string
	inPath: string | null // null → empty sentinel, produce blank white
}

async function runJob(job: Job, size: number): Promise<void> {
	if (job.inPath) {
		await execFileAsync('ffmpeg', [
			'-y',
			'-loglevel', 'error',
			'-i', job.inPath,
			'-vf', `scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=white`,
			job.outPath,
		])
	} else {
		await execFileAsync('ffmpeg', [
			'-y',
			'-loglevel', 'error',
			'-f', 'lavfi',
			'-i', `color=c=white:s=${size}x${size}:d=1`,
			'-frames:v', '1',
			job.outPath,
		])
	}
}

async function main() {
	const args = parseArgs()
	const roomDir = join(args.data, args.room)
	const screenshotsDir = join(roomDir, 'screenshots')
	const outDir = join(roomDir, 'thumbnails')
	mkdirSync(outDir, { recursive: true })

	const entries = readdirSync(screenshotsDir).sort()
	const jobs: Job[] = []
	let skipped = 0

	for (const name of entries) {
		let ts: string
		let inPath: string | null
		if (name.endsWith('.empty')) {
			ts = name.slice(0, -'.empty'.length)
			inPath = null
		} else if (name.endsWith('.png')) {
			const m = name.match(/^(.+?)__x-?\d+_y-?\d+_w-?\d+_h-?\d+\.png$/)
			if (!m) continue
			ts = m[1]
			inPath = join(screenshotsDir, name)
		} else {
			continue
		}

		const outPath = join(outDir, `${ts}.png`)
		if (args.skipExisting && existsSync(outPath)) {
			skipped++
			continue
		}
		jobs.push({ ts, outPath, inPath })
	}

	console.log(`[plan] ${jobs.length} thumbnails (${skipped} pre-existing, ${entries.length} screenshots total)`)

	const t0 = Date.now()
	let done = 0
	let i = 0

	async function worker() {
		while (true) {
			const idx = i++
			if (idx >= jobs.length) return
			await runJob(jobs[idx], args.size)
			done++
			if (done % 50 === 0 || done === jobs.length) {
				const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
				console.log(`  ${done}/${jobs.length}  elapsed=${elapsed}s`)
			}
		}
	}

	await Promise.all(Array.from({ length: args.concurrency }, () => worker()))
	console.log(`done: ${done} thumbnails written to ${outDir}`)
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
