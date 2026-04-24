#!/usr/bin/env tsx
/**
 * Convert raw RoomSnapshot dumps in snapshots_raw/ into "clean" snapshots:
 * id-keyed objects of record state, with `meta` and `lastChangedClock` stripped.
 *
 * Output filenames are prefixed with a zero-padded chronological index, e.g.
 * `042_<original-timestamp>.json`, so lex sort still maps to chronological
 * order while the index gives stable addressability.
 *
 * Usage:
 *   tsx bin/clean-snapshots.ts --room=<roomId> [--data=<path>]
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

interface RawDocument {
	state: { id: string; meta?: unknown; [k: string]: unknown }
	lastChangedClock: number
}

interface RawSnapshot {
	documents: RawDocument[]
	[k: string]: unknown
}

function parseArgs() {
	const here = dirname(fileURLToPath(import.meta.url))
	const args = { room: '', data: join(here, '..', 'data') }
	for (const arg of process.argv.slice(2)) {
		if (arg.startsWith('--room=')) args.room = arg.slice('--room='.length)
		else if (arg.startsWith('--data=')) args.data = arg.slice('--data='.length)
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

function prettyBytes(n: number): string {
	if (n < 1024) return `${n} B`
	if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
	if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
	return `${(n / 1024 ** 3).toFixed(2)} GB`
}

function cleanRecord(state: RawDocument['state']): Record<string, unknown> {
	const { meta: _meta, ...rest } = state
	return rest
}

function main() {
	const args = parseArgs()
	const rawDir = join(args.data, args.room, 'snapshots_raw')
	const outDir = join(args.data, args.room, 'snapshots')
	mkdirSync(outDir, { recursive: true })

	const files = readdirSync(rawDir)
		.filter((f) => f.endsWith('.json'))
		.sort()
	if (files.length === 0) {
		console.error(`no snapshots in ${rawDir}`)
		process.exit(1)
	}

	let totalBytes = 0
	const t0 = Date.now()
	const padWidth = 6

	for (let i = 0; i < files.length; i++) {
		const file = files[i]
		const snap: RawSnapshot = JSON.parse(readFileSync(join(rawDir, file), 'utf8'))
		const records: Record<string, Record<string, unknown>> = {}
		for (const d of snap.documents) records[d.state.id] = cleanRecord(d.state)
		const body = JSON.stringify(records, null, 2)
		const outName = `${String(i).padStart(padWidth, '0')}_${file}`
		writeFileSync(join(outDir, outName), body)
		totalBytes += body.length

		if ((i + 1) % 100 === 0 || i === files.length - 1) {
			const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
			console.log(
				`  ${i + 1}/${files.length} cleaned — ${prettyBytes(totalBytes)} (${elapsed}s)`
			)
		}
	}

	console.log(`done: ${files.length} snapshots, ${prettyBytes(totalBytes)} in ${outDir}`)
}

main()
