/** Saved project-map briefing read by the spawn hooks. The hook serves the newest saved entry and never builds one: a missing or stale entry leaves a request file that the worker answers (project_map_refresh.ts). This module must not import the map builder, so the hook bundle does not load it. */

import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { readRegularFileBounded } from './handle_stat.js'
import { isNetworkPath } from './path_containment.js'
import { mapDenies } from './read_deny.js'
import { atomicWriteText, ensureDirSync } from './util.js'
import { normalizePath } from './paths.js'

/** An entry younger than this is served as it is. */
export const PROJECT_MAP_FRESH_MS = 300_000
/** An older entry is still served, with its age, up to this age; past it no map is shown. */
export const PROJECT_MAP_SAVED_MAX_MS = 7 * 24 * 60 * 60 * 1000
/** The command a reader is pointed at when no fresh map is saved. */
export const PROJECT_MAP_COMMAND = 'token-goat map --compact'
// limit: omit the project map above 64 root entries; revisit-when a measured map walk for an oversized root completes under 1s.
const PROJECT_MAP_MAX_ROOT_ENTRIES = 64
// limit: roots longer than 4096 characters are refused; revisit-when a real project path exceeds it.
const PROJECT_MAP_ROOT_MAX_CHARS = 4096
// Saved entries held in this process, oldest evicted; a newer entry on disk still wins over one held here.
const MEMORY_CAP = 16

export interface SavedProjectMap {
  createdAt: number
  text: string
}

const memory = new Map<string, SavedProjectMap>()

export function projectMapCacheDir(dataRoot: string): string {
  return path.join(dataRoot, 'cache', 'project-map-briefing')
}

/** The entry and request key for a root: its normalized spelling, so one folder spelled two ways shares one entry. */
export function projectMapKey(root: string): string {
  return createHash('sha256').update(normalizePath(root)).digest('hex').slice(0, 32)
}

function entryFile(dataRoot: string, root: string): string {
  return path.join(projectMapCacheDir(dataRoot), `${projectMapKey(root)}.json`)
}

export function projectMapRequestFile(dataRoot: string, root: string): string {
  return path.join(projectMapCacheDir(dataRoot), `${projectMapKey(root)}.request.json`)
}

// limit: 256 KiB per saved entry, a compact map is a few KB; revisit-when: a saved map carries more than a compact map's text.
const SAVED_ENTRY_MAX_BYTES = 256 * 1024

/** The entry file's text, or undefined when it is not a regular file or is larger than the limit; the size is checked before any read. An open or read error throws. */
function readBoundedText(file: string): string | undefined {
  return readRegularFileBounded(file, SAVED_ENTRY_MAX_BYTES)
}

/** The parsed entry, or undefined when the text is damaged or not an entry; errors reading the file propagate. */
function readEntry(file: string): SavedProjectMap | undefined {
  const text = readBoundedText(file)
  if (text === undefined) return undefined
  let parsed: { v?: unknown; createdAt?: unknown; text?: unknown }
  try {
    parsed = JSON.parse(text) as { v?: unknown; createdAt?: unknown; text?: unknown }
  } catch {
    // Damaged JSON is no entry: pruning removes it and the spawn asks for a fresh map.
    return undefined
  }
  if (parsed.v !== 1 || typeof parsed.createdAt !== 'number' || !Number.isFinite(parsed.createdAt) || typeof parsed.text !== 'string') {
    return undefined
  }
  return { createdAt: parsed.createdAt, text: parsed.text }
}

function readEntryFile(file: string): SavedProjectMap | undefined {
  try {
    return readEntry(file)
  } catch {
    // A missing or unreadable entry is no entry: the spawn asks for a fresh map instead.
    return undefined
  }
}

function readDiskEntry(dataRoot: string, root: string): SavedProjectMap | undefined {
  return readEntryFile(entryFile(dataRoot, root))
}

function rememberEntry(key: string, entry: SavedProjectMap): void {
  memory.delete(key)
  memory.set(key, entry)
  while (memory.size > MEMORY_CAP) {
    const oldest = memory.keys().next().value
    if (oldest === undefined) break
    memory.delete(oldest)
  }
}

/** The newest saved entry for `root` of any age, from this process's memory or the disk, whichever was saved later. */
export function loadSavedProjectMap(dataRoot: string, root: string): SavedProjectMap | undefined {
  const key = entryFile(dataRoot, root)
  const onDisk = readDiskEntry(dataRoot, root)
  const held = memory.get(key)
  const newest = onDisk !== undefined && (held === undefined || onDisk.createdAt > held.createdAt) ? onDisk : held
  if (newest !== undefined && newest !== held) rememberEntry(key, newest)
  return newest
}

/** Writes the entry atomically at mode 0600. Fail-open: the next request builds it again. */
export function writeSavedProjectMap(dataRoot: string, root: string, entry: SavedProjectMap): void {
  try {
    ensureDirSync(projectMapCacheDir(dataRoot))
    const target = entryFile(dataRoot, root)
    atomicWriteText(target, JSON.stringify({ v: 1, createdAt: entry.createdAt, text: entry.text }))
    // Remembered only once the disk write landed, so a failed write is never served from memory.
    rememberEntry(target, entry)
  } catch {
    // fail-open: the next request builds the entry again
  }
}

/** Drops the saved entry for `root` from memory and disk, so the next subagent start asks for a map built from the index as it is now. Best-effort. */
export function dropSavedProjectMap(dataRoot: string, root: string): void {
  memory.delete(entryFile(dataRoot, root))
  try {
    fs.rmSync(entryFile(dataRoot, root), { force: true })
  } catch {
    // best-effort cleanup: an entry that stays is replaced by the next build
  }
}

// Where the next pruning starts in each directory's sorted entry names, so successive calls reach every entry.
const pruneCursors = new Map<string, number>()

/** Drops saved entries that are damaged, future-dated or older than PROJECT_MAP_SAVED_MAX_MS, from memory and disk. Each call inspects at most SAVED_SCAN_LIMIT entries, continuing from where the previous call stopped. */
export function pruneSavedProjectMaps(dataRoot: string, nowMs: number): void {
  const dir = projectMapCacheDir(dataRoot)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  // limit: 32 saved entries inspected per pruning call; revisit-when: one pruning call must reach more than 32 entries before the next.
  const entries = names.filter((n) => SAVED_ENTRY_NAME.test(n)).sort()
  if (entries.length === 0) return
  const count = Math.min(SAVED_SCAN_LIMIT, entries.length)
  const cursor = pruneCursors.get(dir) ?? 0
  pruneCursors.set(dir, (cursor + count) % entries.length)
  for (let i = 0; i < count; i++) {
    const name = entries[(cursor + i) % entries.length]
    if (name === undefined) continue
    const file = path.join(dir, name)
    let entry: SavedProjectMap | undefined
    try {
      entry = readEntry(file)
    } catch {
      // An open or read error (EBUSY, EACCES) is not damage: the entry stays for a later pass.
      continue
    }
    const stale = entry === undefined || entry.createdAt > nowMs || nowMs - entry.createdAt > PROJECT_MAP_SAVED_MAX_MS
    if (!stale) continue
    memory.delete(file)
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // a file another writer holds is pruned on a later cycle
    }
  }
}

const SAVED_ENTRY_NAME = /^[0-9a-f]{32}\.json$/
const SAVED_SCAN_LIMIT = 32

function sameFolderName(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function hasFastProjectMapRoot(projectRoot: string): boolean {
  let handle: fs.Dir | undefined
  try {
    handle = fs.opendirSync(projectRoot)
    // Reads one entry past the limit, never the whole folder: a root with 65 or more entries is refused.
    for (let seen = 0; seen <= PROJECT_MAP_MAX_ROOT_ENTRIES; seen++) {
      if (handle.readSync() === null) return true
    }
    return false
  } catch {
    return false
  } finally {
    handle?.closeSync()
  }
}

/** True when `root` may carry a map: an absolute local folder, neither a drive root, a network share nor the home folder, with at most 64 entries. */
export function isProjectMapRoot(root: string): boolean {
  if (!path.isAbsolute(root) || root.length > PROJECT_MAP_ROOT_MAX_CHARS) return false
  for (const ch of root) {
    const code = ch.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) return false
  }
  const resolved = path.resolve(root)
  if (resolved === path.parse(resolved).root) return false
  // A share root is refused before its folder is opened: every entry read would cross the network.
  if (isNetworkPath(resolved)) return false
  if (sameFolderName(resolved, path.resolve(os.homedir()))) return false
  return hasFastProjectMapRoot(resolved)
}

/** Asks the worker for a map of `root`: one request file per root, overwritten on repeat, fail-open. Refused for a root that isProjectMapRoot refuses. */
export function requestProjectMap(dataRoot: string, root: string, now: number = Date.now()): void {
  if (!isProjectMapRoot(root)) return
  const target = projectMapRequestFile(dataRoot, root)
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    ensureDirSync(projectMapCacheDir(dataRoot))
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, root: path.resolve(root), requestedAt: now }), { mode: 0o600 })
    fs.renameSync(tmp, target)
  } catch {
    // fail-open: the next spawn asks again
  }
}

/** Session start: asks for a map only when no entry is saved or the newest one is past the fresh window. */
export function requestProjectMapIfStale(dataRoot: string, root: string, now: number = Date.now()): void {
  const saved = loadSavedProjectMap(dataRoot, root)
  if (saved !== undefined) {
    const ageMs = now - saved.createdAt
    if (ageMs >= 0 && ageMs < PROJECT_MAP_FRESH_MS) return
  }
  requestProjectMap(dataRoot, root, now)
}

/** Longest map line the deny check reads; a longer line is dropped whole. limit: 4096 characters per line; revisit-when: a real map line is longer. */
const DENY_CHECK_MAX_LINE = 4096
/** Most separator-split segments the deny check reads on one line; a line with more is dropped whole. limit: 16 segments; revisit-when: a real map line has more. */
const DENY_CHECK_MAX_SEGMENTS = 16

/** `text` without the lines that name a file the host denies now. A map line names its file as `- <name> (<kind>) — <file>:<lines>`, or as `- <file>` in the recent-files list. */
function withoutDeniedLines(text: string, root: string): string {
  const denied = mapDenies(root)
  return text
    .split(String.fromCharCode(10))
    .filter((line) => !namesDeniedFile(line, root, denied))
    .join(String.fromCharCode(10))
}

/** True when any tail of a `- ` line after a ` — ` separator, with its `:line` suffix removed, is a denied path; a file name may itself hold the separator. */
function namesDeniedFile(line: string, root: string, denied: ReturnType<typeof mapDenies>): boolean {
  if (!line.startsWith('- ')) return false
  if (line.length > DENY_CHECK_MAX_LINE) return true
  const parts = line.slice(2).split(' — ')
  if (parts.length > DENY_CHECK_MAX_SEGMENTS) return true
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = parts.slice(i).join(' — ').replace(/:\d+(?:-\d+)?$/, '')
    if (denied(path.resolve(root, candidate))) return true
  }
  return false
}

function ageText(ageMs: number): string {
  const minutes = Math.round(ageMs / 60_000)
  if (minutes < 120) return `${Math.max(1, minutes)} min`
  const hours = Math.round(ageMs / 3_600_000)
  if (hours < 48) return `${hours} h`
  return `${Math.round(ageMs / 86_400_000)} days`
}

/** The map lines a spawn briefing carries for `root`. A fresh entry is served as saved. An older one is served with its age and a pointer, up to 7 days. Otherwise a pointer alone. Every result that is not fresh leaves a request, and nothing here builds a map. */
export function projectMapBriefingText(dataRoot: string, root: string, now: number = Date.now()): string {
  const saved = loadSavedProjectMap(dataRoot, root)
  const ageMs = saved === undefined ? -1 : now - saved.createdAt
  // A read rule added after the entry was saved still applies, so its denied lines are dropped here.
  const savedText = saved === undefined ? '' : withoutDeniedLines(saved.text, root)
  if (saved !== undefined && ageMs >= 0 && ageMs < PROJECT_MAP_FRESH_MS) return savedText
  requestProjectMap(dataRoot, root, now)
  if (saved !== undefined && ageMs >= 0 && ageMs < PROJECT_MAP_SAVED_MAX_MS) {
    return `${savedText}\nSaved project map is ${ageText(ageMs)} old; run \`${PROJECT_MAP_COMMAND}\` for a fresh one.`
  }
  if (saved !== undefined && ageMs >= 0) {
    return `Saved project map is older than 7 days and is not shown; run \`${PROJECT_MAP_COMMAND}\` for a current one.`
  }
  return `No saved project map; run \`${PROJECT_MAP_COMMAND}\` for one.`
}

/** Clears this process's entries and the saved files under `dataRoot`. Best-effort. */
export function resetSavedProjectMaps(dataRoot: string): void {
  memory.clear()
  try {
    fs.rmSync(projectMapCacheDir(dataRoot), { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}
