#!/usr/bin/env tsx
/**
 * Build per-snapshot diffs for one room.
 *
 * Reads <data>/<roomId>/snapshots/*.json in chronological order (filenames are
 * ISO timestamps with ':' → '-', so lex order = chronological). Writes one
 * corresponding file to <data>/<roomId>/diffs/ per snapshot. The first diff is
 * a base (prev: null, every record in documentsAdded); each subsequent diff
 * carries only the delta from its predecessor.
 *
 * Change detection uses lastChangedClock — per the bucket docs this is a
 * truthful per-record change signal, so no deep-equal is required.
 *
 * Usage:
 *   tsx bin/build-diffs.ts --room=<roomId> [--data=<path>]
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

interface RawDocument {
	state: { id: string; [k: string]: unknown }
	lastChangedClock: number
}

interface Snapshot {
	clock: number
	documentClock: number
	tombstones: Record<string, number>
	tombstoneHistoryStartsAtClock: number
	schema: unknown
	documents: RawDocument[]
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

function main() {
	const args = parseArgs()
	const snapshotsDir = join(args.data, args.room, 'snapshots')
	const diffsDir = join(args.data, args.room, 'diffs')
	mkdirSync(diffsDir, { recursive: true })

	const files = readdirSync(snapshotsDir)
		.filter((f) => f.endsWith('.json'))
		.sort()
	if (files.length === 0) {
		console.error(`no snapshots in ${snapshotsDir}`)
		process.exit(1)
	}

	// Only retain a cheap shape for the previous snapshot: id → lastChangedClock
	// (we don't need the full state in memory to detect changes) plus tombstones.
	let prev: {
		ts: string
		docClocks: Map<string, number>
		tombstones: Record<string, number>
	} | null = null

	let totalBytes = 0
	const t0 = Date.now()

	for (let i = 0; i < files.length; i++) {
		const file = files[i]
		const ts = file.slice(0, -'.json'.length)
		const snap: Snapshot = JSON.parse(readFileSync(join(snapshotsDir, file), 'utf8'))

		const currDocs = new Map<string, RawDocument>()
		for (const d of snap.documents) currDocs.set(d.state.id, d)

		let documentsAdded: RawDocument[] = []
		const documentsModified: RawDocument[] = []
		const documentsRemoved: string[] = []
		let tombstonesAdded: Record<string, number> = {}
		const tombstonesRemoved: string[] = []

		if (!prev) {
			documentsAdded = [...currDocs.values()]
			tombstonesAdded = { ...snap.tombstones }
		} else {
			for (const [id, d] of currDocs) {
				const prevClock = prev.docClocks.get(id)
				if (prevClock === undefined) documentsAdded.push(d)
				else if (prevClock !== d.lastChangedClock) documentsModified.push(d)
			}
			for (const id of prev.docClocks.keys()) {
				if (!currDocs.has(id)) documentsRemoved.push(id)
			}
			for (const id in snap.tombstones) {
				if (!(id in prev.tombstones)) tombstonesAdded[id] = snap.tombstones[id]
			}
			for (const id in prev.tombstones) {
				if (!(id in snap.tombstones)) tombstonesRemoved.push(id)
			}
		}

		const diff: Diff = {
			ts,
			prev: prev?.ts ?? null,
			clock: snap.clock,
			documentClock: snap.documentClock,
			tombstoneHistoryStartsAtClock: snap.tombstoneHistoryStartsAtClock,
			schema: snap.schema,
			documentsAdded,
			documentsModified,
			documentsRemoved,
			tombstonesAdded,
			tombstonesRemoved,
		}
		const body = JSON.stringify(diff)
		writeFileSync(join(diffsDir, file), body)
		totalBytes += body.length

		const nextClocks = new Map<string, number>()
		for (const d of snap.documents) nextClocks.set(d.state.id, d.lastChangedClock)
		prev = { ts, docClocks: nextClocks, tombstones: snap.tombstones }

		if ((i + 1) % 100 === 0 || i === files.length - 1) {
			const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
			console.log(
				`  ${i + 1}/${files.length} diffs written — ${prettyBytes(totalBytes)} (${elapsed}s)`
			)
		}
	}

	console.log(`done: ${files.length} diffs, ${prettyBytes(totalBytes)} in ${diffsDir}`)
}

main()
