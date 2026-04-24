#!/usr/bin/env tsx
/**
 * Build keyframes: verbatim copies of snapshots/<base>.json at every Nth
 * frame (default 100). Used as anchors for `cli snapshot` reconstruction so
 * we don't replay from frame 0 every time.
 *
 * Keyframes are a derived artifact — the output dir is cleared and rebuilt
 * on every run to keep the set in sync with the current --interval.
 *
 * Usage:
 *   tsx bin/build-keyframes.ts --room=<roomId> [--interval=100] [--data=<path>]
 */

import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

function parseArgs() {
	const here = dirname(fileURLToPath(import.meta.url))
	const args = { room: '', data: join(here, '..', 'data'), interval: 100 }
	for (const arg of process.argv.slice(2)) {
		if (arg.startsWith('--room=')) args.room = arg.slice('--room='.length)
		else if (arg.startsWith('--data=')) args.data = arg.slice('--data='.length)
		else if (arg.startsWith('--interval='))
			args.interval = Number(arg.slice('--interval='.length))
		else {
			console.error(`unknown arg: ${arg}`)
			process.exit(1)
		}
	}
	if (!args.room) {
		console.error('--room=<roomId> required')
		process.exit(1)
	}
	if (!Number.isInteger(args.interval) || args.interval < 1) {
		console.error(`--interval must be a positive integer (got ${args.interval})`)
		process.exit(1)
	}
	return args
}

function main() {
	const args = parseArgs()
	const snapshotsDir = join(args.data, args.room, 'snapshots')
	const keyframesDir = join(args.data, args.room, 'keyframes')

	const files = readdirSync(snapshotsDir)
		.filter((f) => f.endsWith('.json'))
		.sort()
	if (files.length === 0) {
		console.error(`no snapshots in ${snapshotsDir}`)
		process.exit(1)
	}

	rmSync(keyframesDir, { recursive: true, force: true })
	mkdirSync(keyframesDir, { recursive: true })

	let written = 0
	for (let i = 0; i < files.length; i += args.interval) {
		const file = files[i]
		copyFileSync(join(snapshotsDir, file), join(keyframesDir, file))
		written++
	}

	console.log(
		`done: ${written} keyframes (every ${args.interval} of ${files.length} snapshots) in ${keyframesDir}`
	)
}

main()
