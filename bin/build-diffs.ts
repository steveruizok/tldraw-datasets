#!/usr/bin/env tsx
/**
 * Build per-snapshot diffs for one room.
 *
 * Reads <data>/<roomId>/snapshots/*.json (id-keyed clean snapshots) in
 * chronological order (filenames are ISO timestamps with ':' → '-', so lex
 * order = chronological). Writes one corresponding file to
 * <data>/<roomId>/diffs/ per snapshot.
 *
 * Output shape:
 *   {
 *     "added":   [ { "id": "<id>", ...full new record... } ],
 *     "updated": [ { "id": "<id>", ...deep-merge partial... } ],
 *     "removed": [ "<id>", ... ]
 *   }
 *
 * The `updated` partial contains only the fields that changed (plus `id`).
 * Deep-merging a partial into the previous snapshot's record yields the new
 * record. Arrays are treated as atomic — any change emits the full new array.
 *
 * First diff: every record goes in `added`, `updated` and `removed` empty.
 *
 * Usage:
 *   tsx bin/build-diffs.ts --room=<roomId> [--data=<path>]
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
type Record_ = { [k: string]: Json }
type Snapshot = { [id: string]: Record_ }

interface Diff {
	added: Record_[]
	updated: Record_[]
	removed: string[]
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

function isPlainObject(v: Json): v is Record_ {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function deepEqual(a: Json, b: Json): boolean {
	if (a === b) return true
	if (typeof a !== typeof b) return false
	if (a === null || b === null) return false
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false
		for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false
		return true
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const ak = Object.keys(a)
		const bk = Object.keys(b)
		if (ak.length !== bk.length) return false
		for (const k of ak) if (!(k in b) || !deepEqual(a[k], b[k])) return false
		return true
	}
	return false
}

/**
 * Smallest partial object such that deep-merging it into `prev` yields `curr`.
 * Returns null if there are no changes. Arrays are atomic (replaced wholesale).
 * If `curr` has removed a key present in `prev`, falls back to including the
 * full current subtree at that level (key-removal isn't expressible via
 * deep-merge without a sentinel — accepting this rare case in v1).
 */
function partialDiff(prev: Record_, curr: Record_): Record_ | null {
	for (const k of Object.keys(prev)) {
		if (!(k in curr)) return { ...curr }
	}
	const out: Record_ = {}
	let changed = false
	for (const k of Object.keys(curr)) {
		if (!(k in prev)) {
			out[k] = curr[k]
			changed = true
			continue
		}
		if (deepEqual(prev[k], curr[k])) continue
		if (isPlainObject(prev[k]) && isPlainObject(curr[k])) {
			const sub = partialDiff(prev[k] as Record_, curr[k] as Record_)
			if (sub !== null) {
				out[k] = sub
				changed = true
			}
		} else {
			out[k] = curr[k]
			changed = true
		}
	}
	return changed ? out : null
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

	let prev: Snapshot = {}
	let totalBytes = 0
	const t0 = Date.now()

	for (let i = 0; i < files.length; i++) {
		const file = files[i]
		const curr: Snapshot = JSON.parse(readFileSync(join(snapshotsDir, file), 'utf8'))

		const added: Diff['added'] = []
		const updated: Diff['updated'] = []
		const removed: Diff['removed'] = []

		for (const id of Object.keys(curr)) {
			if (!(id in prev)) {
				added.push(curr[id])
			} else {
				const delta = partialDiff(prev[id], curr[id])
				if (delta !== null) updated.push({ id, ...delta })
			}
		}
		for (const id of Object.keys(prev)) {
			if (!(id in curr)) removed.push(id)
		}

		const diff: Diff = { added, updated, removed }
		const body = JSON.stringify(diff, null, 2)
		writeFileSync(join(diffsDir, file), body)
		totalBytes += body.length

		prev = curr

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
