import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { isImagePath } from './asset_extensions.js'
import { dataDir } from './constants.js'
import { displaySafePath, hostPathOfIndexKey, normalizePath } from './paths.js'
import { redactIfDotenv } from './dotenv_redact.js'
import { redactSecrets } from './secret_redact.js'
import { atomicWriteText, decodeSource, ensureDirSync, statSize, withFileLock } from './util.js'

const MAX_ENTRIES = 500
// limit: stored evidence text plus embedding bytes, newest first; redaction can grow a 128 KB record past its input size. revisit-when: a project needs more than 64 MB of remembered evidence.
const MAX_CACHE_BYTES = 64 * 1024 * 1024
const MAX_TEXT_BYTES = 128 * 1024
// UTF-32, the least dense encoding decodeSource reads, still yields a UTF-8 byte for each four-byte unit after its four-byte mark and drops up to three trailing bytes, so no longer file can decode to text under the cap.
const MAX_FILE_BYTES = 4 * MAX_TEXT_BYTES + 7
const CACHE_FILE = 'workspace-evidence.json'

export type EvidenceRepresentation = 'file' | 'tool-output'

export interface EvidenceEntry {
  id: string
  projectRoot: string
  source: string
  representation: EvidenceRepresentation
  contentHash: string
  text: string
  createdAt: number
  embedding?: string
  /** The session that recorded this entry; absent on an entry written before the key was stored. */
  sessionKey?: string
}

function cachePath(): string {
  return path.join(dataDir(), CACHE_FILE)
}

function hash(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex')
}

/** What reading the cache file found: `absent` and `ok` are safe to write over, `corrupt` is not a cache at all (its bytes must be kept aside first), `unreadable` is a file that may be fine but could not be read now. */
type CacheRead = { state: 'ok' | 'absent' | 'corrupt' | 'unreadable'; entries: EvidenceEntry[] }

function isEntry(entry: unknown): entry is EvidenceEntry {
  return typeof entry === 'object' && entry !== null &&
    typeof (entry as EvidenceEntry).id === 'string' &&
    typeof (entry as EvidenceEntry).projectRoot === 'string' &&
    typeof (entry as EvidenceEntry).source === 'string' &&
    ((entry as EvidenceEntry).representation === 'file' || (entry as EvidenceEntry).representation === 'tool-output') &&
    typeof (entry as EvidenceEntry).contentHash === 'string' &&
    typeof (entry as EvidenceEntry).text === 'string' &&
    typeof (entry as EvidenceEntry).createdAt === 'number' &&
    ((entry as EvidenceEntry).embedding === undefined || typeof (entry as EvidenceEntry).embedding === 'string') &&
    ((entry as EvidenceEntry).sessionKey === undefined || typeof (entry as EvidenceEntry).sessionKey === 'string')
}

function readCache(): CacheRead {
  let raw: string
  try {
    raw = fs.readFileSync(cachePath(), 'utf8')
  } catch (err) {
    return { state: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable', entries: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { state: 'corrupt', entries: [] }
  }
  if (!Array.isArray(parsed)) return { state: 'corrupt', entries: [] }
  return { state: 'ok', entries: parsed.filter(isEntry) }
}

function load(): EvidenceEntry[] {
  return readCache().entries
}

/** Moves a cache file that does not parse to a sibling name so its bytes stay recoverable, and says whether the live name is now free. One fixed sibling name bounds the leftovers at one file, so a second corruption replaces the first. */
function setCorruptCacheAside(): boolean {
  try {
    fs.renameSync(cachePath(), `${cachePath()}.corrupt`)
    return true
  } catch {
    return false
  }
}

/** The newest entries whose text and embedding bytes fit in `maxBytes`; `entries` is newest first, so the oldest are dropped. */
export function capEntriesToBytes(entries: readonly EvidenceEntry[], maxBytes: number): EvidenceEntry[] {
  const kept: EvidenceEntry[] = []
  let total = 0
  for (const entry of entries) {
    total += Buffer.byteLength(entry.text, 'utf8') + (entry.embedding?.length ?? 0)
    if (total > maxBytes) break
    kept.push(entry)
  }
  return kept
}

/** Read-modify-write of the cache under a cross-process lock, written through a temp file and rename so a concurrent reader never sees a torn file. Every hook is its own process, so an unlocked rewrite loses a concurrent record. Writes nothing when the file could not be read (it would drop what it holds) or the lock was not won in time: evidence caching is an optimization and must never block the caller. A file that does not parse is kept aside, then replaced. */
function updateCache(
  change: (entries: EvidenceEntry[]) => EvidenceEntry[],
  opts: { waitMs?: number; onContended?: () => void } = {},
): boolean {
  try {
    ensureDirSync(dataDir())
    // limit: a record is dropped when the lock stays held past the wait revisit-when: evidence misses show up under parallel sessions
    const wrote = withFileLock(`${cachePath()}.lock`, () => {
      const current = readCache()
      if (current.state === 'unreadable') return false
      if (current.state === 'corrupt' && !setCorruptCacheAside()) return false
      atomicWriteText(cachePath(), JSON.stringify(capEntriesToBytes(change(current.entries).slice(0, MAX_ENTRIES), MAX_CACHE_BYTES)))
      return true
    }, opts)
    return wrote === true
  } catch {
    // Evidence caching is an optimization and must never block the caller.
    return false
  }
}

/** True for a path whose extension names a picture, an icon or a PDF, which no evidence is kept for whatever bytes it holds. */
function isNeverEvidence(filePath: string): boolean {
  const lower = filePath.toLowerCase()
  return isImagePath(filePath) || lower.endsWith('.ico') || lower.endsWith('.pdf')
}

/** A file's text as its evidence is hashed, recorded and verified: decoded by its byte-order mark the way the indexer reads it, or null for a file that cannot fit the cache, which a stat settles before any of a longer file is read. Every side of the cache reads through here, since a hash taken over one decoding never matches a hash taken over another. `filePath` is the index key the entry is recorded under, read at its host path. */
export function readEvidenceFileText(filePath: string): string | null {
  // A picture, icon or PDF is not text: its decoded bytes would be stored as evidence a later session is told to rely on, so it is refused before the file is opened.
  if (isNeverEvidence(filePath)) return null
  const onDisk = hostPathOfIndexKey(filePath)
  const size = statSize(onDisk)
  if (size === null || size > MAX_FILE_BYTES) return null
  const text = decodeSource(fs.readFileSync(onDisk))
  // A zero byte left after decoding by the byte-order mark is binary data (UTF-16 text decodes to none).
  if (text.includes('\0')) return null
  return Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES ? null : text
}

// How long a hook waits on another process's cache write before it skips the record.
const EVIDENCE_LOCK_WAIT_MS = 100
// A file modified this recently may change again within one timestamp tick, so its stat is not trusted.
const RACY_WINDOW_MS = 2000
// limit: 512 remembered file states revisit-when: a resident hook process reads over 512 files in one session
const RECORDED_FILE_STATES_MAX = 512
// Keys of file states already written for a session; a repeat of one returns before hashing.
const recordedFileStates = new Set<string>()
let evidenceLockSkips = 0

/** Records this process skipped because another process held the cache lock past its wait. */
export function evidenceLockSkipCount(): number {
  return evidenceLockSkips
}

/** The stat a file state is keyed on; null when it cannot be read, which records again. */
function fileState(
  source: string,
  sessionKey: string,
  now = Date.now(),
): { key: string; racy: boolean } | null {
  try {
    const stat = fs.statSync(hostPathOfIndexKey(source))
    return {
      key: JSON.stringify([cachePath(), sessionKey, source, stat.mtimeMs, stat.size]),
      racy: now - stat.mtimeMs < RACY_WINDOW_MS,
    }
  } catch {
    // Unknown freshness records again.
    return null
  }
}

function rememberFileState(key: string): void {
  if (recordedFileStates.size >= RECORDED_FILE_STATES_MAX) {
    const oldest = recordedFileStates.values().next().value
    if (oldest !== undefined) recordedFileStates.delete(oldest)
  }
  recordedFileStates.add(key)
}

export function recordEvidence(input: {
  projectRoot: string
  source: string
  representation: EvidenceRepresentation
  text: string
  sessionKey?: string
}): EvidenceEntry | null {
  if (Buffer.byteLength(input.text, 'utf8') > MAX_TEXT_BYTES) return null
  const state = input.representation === 'file' && input.sessionKey !== undefined
    ? fileState(input.source, input.sessionKey)
    : null
  if (state !== null && recordedFileStates.has(state.key)) return null
  const contentHash = hash(input.text)
  // redactSecrets is keyword-driven, so on a dotenv file it catches `API_KEY=...` and misses `DEBUG=true` or any value whose key name does not look like a secret -- a partial redaction, which reads as handled and is not. Apply the file-type rule first: in a dotenv file every value is secret regardless of its key. See dotenv_redact.ts.
  const text = redactSecrets(redactIfDotenv(input.source, input.text)).text
  const projectRoot = normalizePath(input.projectRoot)
  const source = input.representation === 'file' ? normalizePath(input.source) : input.source
  const id = hash(`${projectRoot}\0${source}\0${input.representation}\0${contentHash}`).slice(0, 24)
  const entry: EvidenceEntry = {
    id,
    projectRoot,
    source,
    representation: input.representation,
    contentHash,
    text,
    createdAt: Date.now(),
    ...(input.sessionKey !== undefined ? { sessionKey: input.sessionKey } : {}),
  }
  const wrote = updateCache((entries) => [
    entry,
    ...entries.filter((candidate) =>
      candidate.projectRoot !== projectRoot ||
      candidate.source !== source ||
      candidate.representation !== input.representation,
    ),
  ], {
    waitMs: EVIDENCE_LOCK_WAIT_MS,
    onContended: () => { evidenceLockSkips += 1 },
  })
  if (wrote && state !== null && !state.racy) rememberFileState(state.key)
  return entry
}

export function findVerifiedFileEvidence(
  projectRoot: string,
  source: string,
  currentText: string | (() => string | null),
  callerSessionKey?: string,
): EvidenceEntry | null {
  const normalizedRoot = normalizePath(projectRoot)
  const normalizedSource = normalizePath(source)
  // The caller's own entry is text it read earlier and may have lost to a compaction, so it is not evidence from elsewhere; an entry with no key is kept, as before.
  const candidates = load().filter((entry) =>
    entry.projectRoot === normalizedRoot &&
    entry.source === normalizedSource &&
    entry.representation === 'file' &&
    (callerSessionKey === undefined || entry.sessionKey !== callerSessionKey),
  )
  if (candidates.length === 0) return null

  // The hook can defer opening the file until the cache proves there is a matching path to verify.
  const text = typeof currentText === 'function' ? currentText() : currentText
  if (text === null) return null
  const currentHash = hash(text)
  return candidates.find((entry) => entry.contentHash === currentHash) ?? null
}

export function searchEvidence(projectRoot: string, query: string, limit = 10): EvidenceEntry[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []
  const root = normalizePath(projectRoot)
  return load()
    .filter((entry) => entry.projectRoot === root)
    .map((entry) => ({ entry, score: tokens.reduce((score, token) => score + Number(entry.text.toLowerCase().includes(token)), 0) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || b.entry.createdAt - a.entry.createdAt)
    .slice(0, limit)
    .map(({ entry }) => entry)
}

function decodeEmbedding(encoded: string | undefined): Float32Array | null {
  if (encoded === undefined) return null
  try {
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.length === 0 || bytes.length % Float32Array.BYTES_PER_ELEMENT !== 0) return null
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / Float32Array.BYTES_PER_ELEMENT)
  } catch {
    return null
  }
}

function encodeEmbedding(vector: readonly number[]): string {
  const values = Float32Array.from(vector)
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString('base64')
}

function cosineSimilarity(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) return Number.NEGATIVE_INFINITY
  let dot = 0
  let leftMagnitude = 0
  let rightMagnitude = 0
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    dot += a * b
    leftMagnitude += a * a
    rightMagnitude += b * b
  }
  return leftMagnitude === 0 || rightMagnitude === 0
    ? Number.NEGATIVE_INFINITY
    : dot / Math.sqrt(leftMagnitude * rightMagnitude)
}

// limit: entries without a stored vector that one search embeds, newest first, the rest wait for a later search. revisit-when: a first search over a full cache is slow enough to notice.
export const MAX_EMBEDS_PER_SEARCH = 200

/** A cached entry with its L2 distance from the query, the same measure the dense hits of `semantic` carry (the embeddings are unit vectors, so it follows from the cosine). */
export type EvidenceHit = EvidenceEntry & { distance: number }

export interface EvidenceSearchOptions {
  /** Drops entries before any of them is embedded or scored, so an entry the caller may not show neither costs a slot of `limit` nor reaches the model. */
  keepAllowed?: (entries: EvidenceEntry[]) => EvidenceEntry[]
  /** Told how many entries without a vector were left unembedded by MAX_EMBEDS_PER_SEARCH. */
  onLeftOut?: (count: number) => void
}

/** The project's cached entries nearest the query by meaning, closest first, each with its distance. Nothing is dropped for being far: the caller applies the relevance floor, as it does for dense hits. */
export async function searchEvidenceSemantically(projectRoot: string, query: string, limit = 10, options: EvidenceSearchOptions = {}): Promise<EvidenceHit[]> {
  if (query.trim() === '') return []
  const { embedTexts, isAvailable } = await import('./embeddings.js')
  if (!isAvailable()) return []
  const root = normalizePath(projectRoot)
  // Score every entry the project holds (bounded by MAX_ENTRIES = 500 total across all projects, so this project's slice is cheap to run cosine similarity over) before capping to `limit`: a pre-score slice by recency would drop entries that outrank whatever survives it, silently reporting a miss for evidence the cache actually holds.
  const projectEntries = load().filter((entry) => entry.projectRoot === root)
  const entries = options.keepAllowed !== undefined ? options.keepAllowed(projectEntries) : projectEntries
  if (entries.length === 0) return []

  try {
    const unembedded = entries.filter((entry) => decodeEmbedding(entry.embedding) === null).sort((left, right) => right.createdAt - left.createdAt)
    const missing = unembedded.slice(0, MAX_EMBEDS_PER_SEARCH)
    if (unembedded.length > missing.length) options.onLeftOut?.(unembedded.length - missing.length)
    const vectors = await embedTexts([query, ...missing.map((entry) => entry.text)])
    const queryVector = vectors[0]
    if (queryVector === undefined) return []
    for (let index = 0; index < missing.length; index += 1) {
      const vector = vectors[index + 1]
      if (vector !== undefined) missing[index]!.embedding = encodeEmbedding(vector)
    }
    if (missing.length > 0) {
      const updated = new Map(entries.map((entry) => [entry.id, entry]))
      updateCache((current) => current.map((entry) => updated.get(entry.id) ?? entry))
    }

    const queryValues = Float32Array.from(queryVector)
    return entries
      .map((entry) => ({ entry, score: cosineSimilarity(queryValues, decodeEmbedding(entry.embedding) ?? new Float32Array()) }))
      .filter(({ score }) => Number.isFinite(score))
      .sort((left, right) => right.score - left.score || right.entry.createdAt - left.entry.createdAt)
      .slice(0, limit)
      .map(({ entry, score }) => ({ ...entry, distance: Math.sqrt(Math.max(0, 2 - 2 * score)) }))
  } catch {
    return []
  }
}

export function buildDeltaCapsule(projectRoot: string, limit = 8): string | null {
  const root = normalizePath(projectRoot)
  const changed: EvidenceEntry[] = []
  for (const entry of load()) {
    if (changed.length >= limit) break
    if (entry.projectRoot !== root || entry.representation !== 'file') continue
    // A picture's row from an earlier version is never evidence now, and would read as changed at every session start.
    if (isNeverEvidence(entry.source)) continue
    try {
      // A file that is gone has nothing left to read afresh: naming it would repeat at every session start and crowd out a changed one.
      if (statSize(hostPathOfIndexKey(entry.source)) === null) continue
      const current = readEvidenceFileText(entry.source)
      if (current === null || hash(current) !== entry.contentHash) changed.push(entry)
    } catch {
      changed.push(entry)
    }
  }
  if (changed.length === 0) return null
  // The path is repository-authored: it comes from whatever file a Read touched, and this capsule is delivered as a SessionStart context block token-goat speaks in its own voice. A checkout containing a file named with our own marker would otherwise put an instruction-shaped line into that block, so the path goes through the same display helper every other model-facing path in this codebase uses.
  return `Cross-session evidence changed since it was cached:\n${changed.map((entry) => `- ${displaySafePath(entry.source)} (use a fresh surgical read)`).join('\n')}`
}
