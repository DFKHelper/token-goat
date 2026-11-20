/** Counts path-like tool-input keys that no hook reads, so a renamed host key shows up in doctor. A tool that always carries a path arrived with no key the hooks read a path from, but with another key that looks like a path. Loaded lazily by hook_registry.ts only after its cheap gate (a path-mandatory tool with no path) passes, so the hook's eager set stays small. Keys only -- a value is inspected here and never leaves this module. */
import type { HookEvent } from './hook_registry.js'
import * as path from 'node:path'
import { getDb } from './db.js'
import { dataDir } from './constants.js'
import { registerReset } from './reset.js'
import { getHarnessName } from './bridges/registry.js'
import { extractErrorMessage } from './util.js'
import { readGlobalDb, recordStatWriteFailure, UNMAPPED_TOOL_RETENTION_DAYS, withTelemetryWriteDb } from './stats.js'

/** Keys that carry file content or edit text, never a location; a single-line value there can contain a slash without being a path. */
const CONTENT_KEYS: ReadonlySet<string> = new Set([
  'content', 'file_text', 'old_string', 'new_string', 'old_str', 'new_str', 'new_source', 'text', 'command', 'patch', 'diff', 'input',
])

/** A key name that says "location": ends in path, file, filename, dir, directory or uri (optionally plural), any case or separator. */
const PATH_KEY_NAME = /(path|file|filename|dir|directory|uri)s?$/i

/** A single-line string shaped like a filesystem location: drive letter, UNC, rooted, home-relative, dot-relative or file URI. */
const PATH_VALUE = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/]|\.{1,2}[\\/]|file:\/\/)/

const MAX_VALUE_CHARS = 4096
/** A host key name is stored as itself only when it is a plain identifier of at most 32 characters; any other shape becomes the one placeholder below, so a key that is a path never reaches the table or doctor. */
const KEY_NAME_SHAPE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/
const NON_IDENTIFIER_KEY = '<non-identifier key>'
const MAX_TOOL_NAME_CHARS = 200

/** Most distinct input-key names kept per (harness, tool); a hostile payload cannot grow the table past this, new names beyond it are skipped. */
export const MAX_UNMAPPED_INPUT_KEYS_PER_TOOL = 32

/** Keyed by (harness, tool, key name); the value is never a column. Created here, on first use, so the hook's eager schema stays untouched. */
const SCHEMA = `CREATE TABLE IF NOT EXISTS unmapped_input_keys (
  harness TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  key_name TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (harness, tool_name, key_name)
)`

/** One row of the unmapped-input-key histogram. */
export interface UnmappedInputKeyRow {
  harness: string
  tool_name: string
  key_name: string
  hits: number
  last_seen: number
}

function looksLikePathValue(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_VALUE_CHARS && !/[\r\n]/.test(value) && PATH_VALUE.test(value)
}

/** Display- and storage-safe form of a host-supplied key name: a plain identifier is kept as itself, and any other shape becomes the placeholder. */
function safeKeyName(key: string): string {
  return KEY_NAME_SHAPE.test(key) ? key : NON_IDENTIFIER_KEY
}

/** The path-like input keys of `event` that no hook reads, each once even when two raw names share a placeholder. The caller has already established that the tool names a file and that no path was found; names are sanitized and values are never returned. */
export function findUnmappedPathKeys(event: HookEvent): string[] {
  const found = new Set<string>()
  for (const [key, value] of Object.entries(event.toolInput)) {
    if (CONTENT_KEYS.has(key)) continue
    const byName = PATH_KEY_NAME.test(key) && typeof value === 'string' && value !== '' && !/[\r\n]/.test(value)
    if (byName || looksLikePathValue(value)) found.add(safeKeyName(key))
  }
  return [...found]
}

/** Databases whose unmapped_input_keys table this process has already created, keyed on the resolved global.db path. Only the schema step is cached; the connection is opened per call and every call still upserts, so hits counts every occurrence. Cleared with the other module caches, not per request: a resident hook server keeps it for its life. */
const schemaReady = new Set<string>()
registerReset(() => schemaReady.clear())

/** One telemetry write: the schema step runs only when `dbPath` is not yet cached, then the prune and one upsert per key. The prune stays per call: it also resets an expired row that a key arrives for again, so gating it on a new key would change what that key's row says. */
function writeKeys(dbPath: string, harness: string, tool: string, keys: string[], now: number): void {
  withTelemetryWriteDb((db) => {
    if (!schemaReady.has(dbPath)) {
      db.exec(SCHEMA)
      schemaReady.add(dbPath)
    }
    db.prepare('DELETE FROM unmapped_input_keys WHERE last_seen < ?').run(now - UNMAPPED_TOOL_RETENTION_DAYS * 86400)
    // One statement per key: the cap check and the insert are the same write, so two processes cannot both pass a count taken before either inserted. A key already kept always takes the upsert.
    const upsert = db.prepare(
      `INSERT INTO unmapped_input_keys (harness, tool_name, key_name, first_seen, last_seen, hits)
       SELECT ?, ?, ?, ?, ?, 1
       WHERE EXISTS (SELECT 1 FROM unmapped_input_keys WHERE harness = ? AND tool_name = ? AND key_name = ?)
          OR (SELECT COUNT(*) FROM unmapped_input_keys WHERE harness = ? AND tool_name = ?) < ?
       ON CONFLICT(harness, tool_name, key_name) DO UPDATE SET
         hits = hits + 1,
         last_seen = excluded.last_seen`,
    )
    for (const key of keys) {
      upsert.run(harness, tool, key, now, now, harness, tool, key, harness, tool, MAX_UNMAPPED_INPUT_KEYS_PER_TOOL)
    }
  })
}

/** Record every unmapped path-like key of `event` under its tool name, once per key per call. Best-effort: a failure goes to the out-of-band stats failure log, never stdout, and never reaches the hook. */
export function recordUnmappedPathKeys(event: HookEvent): void {
  try {
    const keys = findUnmappedPathKeys(event)
    if (keys.length === 0 || typeof event.toolName !== 'string') return
    const now = Math.floor(Date.now() / 1000)
    const harness = getHarnessName()
    const tool = event.toolName.slice(0, MAX_TOOL_NAME_CHARS)
    const dbPath = path.join(dataDir(), 'global.db')
    try {
      writeKeys(dbPath, harness, tool, keys, now)
    } catch (e) {
      // The table vanished after the cache said ready (database deleted or replaced under a resident server): forget it and redo the schema once.
      if (!schemaReady.has(dbPath) || !/no such table/i.test(extractErrorMessage(e))) throw e
      schemaReady.delete(dbPath)
      writeKeys(dbPath, harness, tool, keys, now)
    }
  } catch (e) {
    recordStatWriteFailure('unmapped_input_key', e)
  }
}

/** Read the unmapped-input-key histogram back, busiest first. Returns `[]` only when the table is absent (no drift was ever recorded); a locked, corrupt or unreadable database throws, so the caller reports it instead of reading it as "nothing recorded". */
export function readUnmappedInputKeys(dbPath?: string, homeDir?: string): UnmappedInputKeyRow[] {
  const db = dbPath ? getDb(dbPath) : readGlobalDb(homeDir)
  try {
    return db
      .prepare('SELECT harness, tool_name, key_name, hits, last_seen FROM unmapped_input_keys ORDER BY hits DESC, key_name ASC')
      .all() as UnmappedInputKeyRow[]
  } catch (e) {
    if (/no such table/i.test(extractErrorMessage(e))) return []
    throw e
  }
}
