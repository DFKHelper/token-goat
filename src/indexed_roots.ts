/** Which projects were indexed on purpose: by `token-goat index`, or by the first index `install` queues. Session start's indexed reminder and its drift sweep both key on this, and so does install's "already indexed" skip. Symbols in the index cannot answer it, because the edit hook and the worker index single files in a project nobody indexed: one edited file made the whole repository read as indexed, and the drift sweep then queued every other tracked file as "changed outside this session". */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { loadConfig } from './config.js'
import { globalDbPath } from './constants.js'
import { getDb, getReadDb } from './db.js'
import { canonicalize } from './path_containment.js'
import { isTooShallowToPrune } from './known_roots.js'
import { findProject } from './project.js'
import { pathEqClause } from './sql_path.js'
import { foldPath, isUnderBlockedRoot, normalizePath } from './util.js'

/** The root a marker is filed under: the project `dir` belongs to, spelled as known_roots spells it, or `dir` itself for a folder with no project marker (a non-git folder indexed with `--walk`). */
function indexedRootOf(dir: string): string | null {
  const project = findProject(dir)
  if (project !== null) return normalizePath(project.root)
  try {
    return normalizePath(canonicalize(path.resolve(dir)))
  } catch {
    return null
  }
}

/** The deepest root an index run recorded that holds `filePath`, or undefined. The skip check tests a file against the root its index walked, so the worker drain and `index --walk` agree on a project kept under a folder named like a skip dir. known_roots is not read here: it stores the nearest marker, which a vendored package carries, so a vendored tree would count as a root of its own and escape its skip. */
export function nearestIndexedRoot(filePath: string, dbPath: string = globalDbPath()): string | undefined {
  const file = foldPath(normalizePath(filePath))
  let best: string | undefined
  let bestLength = -1
  for (const { root } of getReadDb(dbPath).prepare('SELECT root FROM indexed_roots').all() as Array<{ root: string }>) {
    if (isTooShallowToPrune(root)) continue
    const folded = foldPath(normalizePath(root)).replace(/\/+$/, '')
    if (folded.length <= bestLength) continue
    if (file === folded || file.startsWith(`${folded}/`)) {
      best = root
      bestLength = folded.length
    }
  }
  return best
}

/** The indexed roots at or below `dir`, shortest first: an index run inside a package of a repository records the package, not the repository's top level. Compared the way {@link nearestIndexedRoot} does. */
export function indexedRootsUnder(dir: string, dbPath: string = globalDbPath()): string[] {
  const top = foldPath(normalizePath(dir)).replace(/\/+$/, '')
  const found: string[] = []
  for (const { root } of getReadDb(dbPath).prepare('SELECT root FROM indexed_roots').all() as Array<{ root: string }>) {
    if (isTooShallowToPrune(root)) continue
    const folded = foldPath(normalizePath(root)).replace(/\/+$/, '')
    if (folded === top || folded.startsWith(`${top}/`)) found.push(root)
  }
  return found.sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
}

/** Record that the project containing `dir` was indexed on purpose. Never throws: the indexing it records has already happened, and a marker that failed to write costs only the indexed reminder. */
export function recordIndexedRoot(dir: string, dbPath: string = globalDbPath()): void {
  try {
    const root = indexedRootOf(dir)
    if (root === null) return
    getDb(dbPath).prepare('INSERT INTO indexed_roots (root, indexed_ms) VALUES (?, ?) ON CONFLICT(root) DO UPDATE SET indexed_ms = excluded.indexed_ms').run(root, Date.now())
  } catch {
    // best-effort, see above
  }
}

/** The nearest folder at or above `root` (normalized, forward slashes) that holds a `.git` entry, file or directory, or undefined when none does. A file system walk only: a worktree or submodule keeps a `.git` file, and a nested repository keeps its own, which ends the walk there. */
function gitTopAbove(root: string): string | undefined {
  for (let dirOf = root; ; dirOf = path.posix.dirname(dirOf)) {
    if (fs.existsSync(`${dirOf}/.git`)) return dirOf
    if (path.posix.dirname(dirOf) === dirOf) return undefined
  }
}

/** The recorded root that stands for the project containing `dir`, or undefined: the project's own root when it was recorded, else a recorded ancestor of it that lies inside the same git repository (a package under an indexed monorepo root). A nested repository of its own is never covered by its parent's record, and with no `.git` found above the project only the exact root counts. Reads the file system only, so session start adds no process spawn. Undefined on any failure. */
export function recordedRootOf(dir: string | undefined, dbPath: string = globalDbPath(), blockedRoots?: readonly string[]): string | undefined {
  return recordedRootMatch(dir, dbPath, blockedRoots)?.root
}

/** {@link recordedRootOf} plus whether the record came from a root above the project's own, which tells session start whether to sweep that root or the folder it was started in. A project, or a recorded root, under `worker.blocked_roots` has no match whatever an earlier index run recorded, because the worker never indexes a path there; a caller that already holds the exclusion list passes it, otherwise it is read, and only once a record is found. */
export function recordedRootMatch(dir: string | undefined, dbPath: string = globalDbPath(), blockedRoots?: readonly string[]): { root: string; ancestor: boolean } | undefined {
  if (dir === undefined) return undefined
  try {
    const found = unblockedMatch(dir, dbPath)
    if (found === undefined) return undefined
    const blocked = blockedRoots ?? loadConfig().worker.blocked_roots
    return isUnderBlockedRoot(found.project, blocked) || isUnderBlockedRoot(found.root, blocked) ? undefined : { root: found.root, ancestor: found.ancestor }
  } catch {
    return undefined
  }
}

/** The recorded-root lookup behind {@link recordedRootMatch}, before the blocked-root check, with the project root it started from. */
function unblockedMatch(dir: string, dbPath: string): { root: string; ancestor: boolean; project: string } | undefined {
  const root = indexedRootOf(dir)
  if (root === null) return undefined
  const stmt = getReadDb(dbPath).prepare(`SELECT root FROM indexed_roots WHERE ${pathEqClause('root')} LIMIT 1`)
  const lookup = (candidate: string): string | undefined => (stmt.get(foldPath(candidate)) as { root: string } | undefined)?.root
  const exact = lookup(root)
  if (exact !== undefined) return { root: exact, ancestor: false, project: root }
  const top = gitTopAbove(root)
  if (top === undefined) return undefined
  for (let dirOf = path.posix.dirname(root); dirOf.length >= top.length && dirOf !== path.posix.dirname(dirOf); dirOf = path.posix.dirname(dirOf)) {
    const found = lookup(dirOf)
    if (found !== undefined) return { root: found, ancestor: true, project: root }
  }
  return undefined
}

/** True when the project containing `dir` was indexed on purpose (see {@link recordIndexedRoot}), itself or through a recorded root above it in the same repository (see {@link recordedRootOf}), and not under `worker.blocked_roots`. False on any failure, which reads as "not indexed": the generic reminder and no drift sweep. */
export function isIndexedRoot(dir: string | undefined, dbPath: string = globalDbPath(), blockedRoots?: readonly string[]): boolean {
  return recordedRootOf(dir, dbPath, blockedRoots) !== undefined
}
