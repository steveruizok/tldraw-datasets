#!/usr/bin/env tsx
/**
 * Reconstruct a full RoomSnapshot from a diff chain.
 *
 * Loads every diff in <data>/<roomId>/diffs/ in chronological order up to and
 * including --ts (or the latest if --ts is omitted), replays it onto an
 * in-memory state, and emits the resulting snapshot to --out (or stdout).
 *
 * Usage:
 *   tsx bin/reconstruct.ts --room=<roomId> [--ts=<ts>] [--out=<path>] [--data=<path>]
 */

import { readdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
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

function parseArgs() {
	const here = dirname(fileURLToPath(import.meta.url))
	const args = { room: '', ts: '', out: '', data: join(here, '..', 'data') }
	for (const arg of process.argv.slice(2)) {
		if (arg.startsWith('--room=')) args.room = arg.slice('--room='.length)
		else if (arg.startsWith('--ts=')) args.ts = arg.slice('--ts='.length)
		else if (arg.startsWith('--out=')) args.out = arg.slice('--out='.length)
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

function main() {
	const args = parseArgs()
	const diffsDir = join(args.data, args.room, 'diffs')

	const all = readdirSync(diffsDir)
		.filter((f) => f.endsWith('.json'))
		.sort()
	if (all.length === 0) {
		console.error(`no diffs in ${diffsDir}`)
		process.exit(1)
	}

	const targetFile = args.ts ? `${args.ts}.json` : all[all.length - 1]
	const cut = all.indexOf(targetFile)
	if (cut < 0) {
		console.error(`no diff matching ${targetFile} in ${diffsDir}`)
		process.exit(1)
	}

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

	const snapshot = {
		clock,
		documentClock,
		tombstones,
		tombstoneHistoryStartsAtClock,
		schema,
		documents: [...docs.values()],
	}
	const body = JSON.stringify(snapshot)
	if (args.out) {
		writeFileSync(args.out, body)
		console.error(
			`wrote ${args.out} (applied ${cut + 1} diffs, ${snapshot.documents.length} documents)`
		)
	} else {
		process.stdout.write(body)
	}
}

main()
