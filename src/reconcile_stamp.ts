/** What session start remembers per project, in the reconcile_cursor table under the root, a NUL and a word (`swept`, `slowlist`), so index_prune.ts removes the rows with the project: a recent complete sweep, and a listing known to be slow. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { globalDbPath } from './constants.js'
import { getDb } from './db.js'
import { envInt } from './env.js'

/** How long a complete sweep stands in for a new one at session start. */
export const SESSION_SWEEP_REUSE_MS = 5 * 60 * 1000

/** How long a project whose listing missed the deadline goes straight to the worker. */
export const SLOW_LISTING_MEMORY_MS = 60 * 60 * 1000

// Named here rather than in constants.ts, which feeds the parser fingerprint.
const MEMORY_OVERRIDE_ENV = 'TOKEN_GOAT_RECONCILE_MEMORY_MS'

const SWEPT = 'swept'
const SLOW_LISTING = 'slowlist'

/** What the stamp holds for a sweep whose git state could not be read: it matches nothing, so the next start sweeps. */
const UNREADABLE_MARK = 'unreadable'

const HEX_SHA = /^[0-9a-f]{40,64}$/

function readTrimmed(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    return null
  }
}

/** The sha a ref names, from a loose ref file or packed-refs; null when neither names it. */
function resolveRef(gitDirs: readonly string[], ref: string): string | null {
  for (const dir of gitDirs) {
    const loose = readTrimmed(path.join(dir, ...ref.split('/')))
    if (loose !== null && HEX_SHA.test(loose)) return loose
  }
  for (const dir of gitDirs) {
    for (const line of (readTrimmed(path.join(dir, 'packed-refs')) ?? '').split(/\r?\n/)) {
      const space = line.indexOf(' ')
      if (space > 0 && line.slice(space + 1) === ref && HEX_SHA.test(line.slice(0, space))) return line.slice(0, space)
    }
  }
  return null
}

/** The `.git` entry at or above `projectRoot`, resolved to the directory holding HEAD and the index (a linked worktree's `.git` file names it); undefined outside a repository, null when the entry cannot be read. */
function findGitDir(projectRoot: string): string | null | undefined {
  let dir = path.resolve(projectRoot)
  for (;;) {
    const entry = path.join(dir, '.git')
    try {
      const st = fs.statSync(entry)
      if (st.isDirectory()) return entry
      const first = (readTrimmed(entry) ?? '').split(/\r?\n/)[0] ?? ''
      return first.startsWith('gitdir:') && first.slice(7).trim() !== '' ? path.resolve(dir, first.slice(7).trim()) : null
    } catch {
      // Not here; look one level up.
    }
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** The commit HEAD names and the mtime of the index file, read from the files without starting git. '' outside a repository (the age alone decides there); null when either cannot be read. */
export function readGitMark(projectRoot: string): string | null {
  const gitDir = findGitDir(projectRoot)
  if (gitDir === undefined) return ''
  if (gitDir === null) return null
  try {
    const head = readTrimmed(path.join(gitDir, 'HEAD'))
    if (head === null) return null
    const common = readTrimmed(path.join(gitDir, 'commondir'))
    const dirs = common === null ? [gitDir] : [gitDir, path.resolve(gitDir, common)]
    const sha = head.startsWith('ref: ') ? resolveRef(dirs, head.slice(5).trim()) : HEX_SHA.test(head) ? head : null
    if (sha === null) return null
    return `git:${sha}:${fs.statSync(path.join(gitDir, 'index')).mtimeMs}`
  } catch {
    return null
  }
}

function keyOf(projectRoot: string, word: string): string {
  return `${projectRoot}\u0000${word}`
}

/** Best-effort: a failed write only means the next session decides without this fact. */
function writeMark(dbPath: string, projectRoot: string, word: string, nowMs: number, note = ''): void {
  try {
    getDb(dbPath)
      .prepare(
        'INSERT INTO reconcile_cursor (root, last_scanned_path, updated_at) VALUES (?, ?, ?) ON CONFLICT(root) DO UPDATE SET last_scanned_path = excluded.last_scanned_path, updated_at = excluded.updated_at',
      )
      .run(keyOf(projectRoot, word), note, nowMs)
  } catch {
    // Best-effort, see the doc comment above.
  }
}

/** The window a mark counts for: `windowMs`, or the value of TOKEN_GOAT_RECONCILE_MEMORY_MS when set (0 makes every session start sweep and list for itself). */
function windowFor(windowMs: number): number {
  return envInt(MEMORY_OVERRIDE_ENV, windowMs, 0, 24 * 60 * 60 * 1000)
}

/** Whether the mark is younger than the window; missing, unreadable or future-dated reads false so the work is done. */
function markIsFresh(dbPath: string, projectRoot: string, word: string, windowMs: number, nowMs: number): boolean {
  try {
    const row = getDb(dbPath).prepare('SELECT updated_at FROM reconcile_cursor WHERE root = ?').get(keyOf(projectRoot, word)) as { updated_at: number } | undefined
    if (row === undefined) return false
    const age = nowMs - row.updated_at
    return age >= 0 && age < windowFor(windowMs)
  } catch {
    return false
  }
}

/** Record that a sweep of `projectRoot` finished a full lap at `nowMs`. `gitMark` is {@link readGitMark} taken before the sweep listed the files (null: unreadable, so the stamp never matches); left out, it is read now. */
export function writeSweepStamp(dbPath: string, projectRoot: string, nowMs: number = Date.now(), gitMark: string | null = readGitMark(projectRoot)): void {
  writeMark(dbPath, projectRoot, SWEPT, nowMs, gitMark ?? UNREADABLE_MARK)
}

/** Whether a complete sweep of `projectRoot` finished within {@link SESSION_SWEEP_REUSE_MS} before `nowMs` and the commit HEAD names and the index file's mtime are still the ones the sweep started from; unreadable git state reads false so the sweep runs. */
export function sweptRecently(projectRoot: string, dbPath: string = globalDbPath(), nowMs: number = Date.now()): boolean {
  if (!markIsFresh(dbPath, projectRoot, SWEPT, SESSION_SWEEP_REUSE_MS, nowMs)) return false
  const now = readGitMark(projectRoot)
  if (now === null) return false
  try {
    const row = getDb(dbPath).prepare('SELECT last_scanned_path FROM reconcile_cursor WHERE root = ?').get(keyOf(projectRoot, SWEPT)) as { last_scanned_path: string } | undefined
    return row !== undefined && row.last_scanned_path === now
  } catch {
    return false
  }
}

/** Record that `git ls-files` in `projectRoot` missed the session-start deadline at `nowMs`. */
export function markListingSlow(projectRoot: string, dbPath: string = globalDbPath(), nowMs: number = Date.now()): void {
  writeMark(dbPath, projectRoot, SLOW_LISTING, nowMs)
}

/** Whether a listing of `projectRoot` missed the deadline within {@link SLOW_LISTING_MEMORY_MS} before `nowMs`. */
export function listingKnownSlow(projectRoot: string, dbPath: string = globalDbPath(), nowMs: number = Date.now()): boolean {
  return markIsFresh(dbPath, projectRoot, SLOW_LISTING, SLOW_LISTING_MEMORY_MS, nowMs)
}

/** Forget a slow listing once one finishes inside the deadline. */
export function clearListingSlow(projectRoot: string, dbPath: string = globalDbPath()): void {
  try {
    getDb(dbPath).prepare('DELETE FROM reconcile_cursor WHERE root = ?').run(keyOf(projectRoot, SLOW_LISTING))
  } catch {
    // Best-effort: the mark ages out on its own.
  }
}
