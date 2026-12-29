/** Persistent store for loaded-skill bodies. Every skill load records the body to a text file under `data_dir() / "skills"` keyed by session ID, skill name, and content hash. After compaction, the agent can recall the full body via the CLI without re-invoking the skill. Why a separate disk store: - Skill bodies can be tens of KB. Inlining into session JSON bloats round trips. - CLI retrieval can stream the file directly without re-parsing JSON. - Retention is simple to bound by total bytes via LRU eviction. - Cross-session dedup: the same skill body reuses the existing file. A later session that loads that body writes only a small `<its outputId>.load` record naming the shared body, so the load still counts as that session's own. */

import * as fs from 'fs/promises'
import { resolve } from 'path'
import { copilotSkillPath } from './copilot_skill_path.js'
import { claudeConfigDir } from './claude_config_dir.js'
import { dataDir } from './constants.js'
import { shortFingerprint } from './fingerprint.js'
import { atomicWriteText, ensureDirSync, foldPath, isCodeFenceDelimiter, safeSlice, stripLower } from './util.js'
import { registerReset } from './reset.js'
import { readdirSync, readFileSync, existsSync, statSync, unlinkSync } from 'node:fs'
import { DEFAULT_MAX_COUNT, DEFAULT_MAX_AGE_MS } from './disk_cache.js'
import { redactSecrets } from './secret_redact.js'
import { recordStat } from './stats.js'
import { parseSkillSectionSpec } from './skill_section_spec.js'

const COMPACT_END_MARKER = '<!-- COMPACT_END -->'

// The 'skills' subdir name, exported so prune-cache/clean-cache (cache_session_commands.ts) can include it in their managed-subdirs list. Unlike the other cache subdirs, entries here are plain .txt/.meta/.hits/@compact files rather than disk_cache.ts's JSON blob envelope, so eviction is handled by this module's own pruneSkillOutputs rather than the generic pruneBlobs.
export const SKILLS_OUTPUT_SUBDIR = 'skills'

let _skillOutputsDirOverride: string | null = null
let _skillsSourceDirOverride: string | null = null
let _pluginsManifestPathOverride: string | null = null

export function setSkillOutputsDirForTesting(dir: string | null): void {
  _skillOutputsDirOverride = dir
}

export function setSkillsSourceDirForTesting(dir: string | null): void {
  _skillsSourceDirOverride = dir
}

export function setPluginsManifestPathForTesting(p: string | null): void {
  _pluginsManifestPathOverride = p
}

registerReset(() => {
  _skillOutputsDirOverride = null
  _skillsSourceDirOverride = null
  _pluginsManifestPathOverride = null
  inProcessHitLockQueues.clear()
})

export interface SkillMeta {
  readonly outputId: string
  readonly skillName: string
  readonly contentSha: string
  readonly bodyBytes: number
  readonly ts: number
  readonly truncated: boolean
  readonly sourcePath?: string
  /** The safe fragment of the parent session, set when a subagent stored this copy under its own `<session>:agent:<id>` key, so the parent's `skill-body` finds it. */
  readonly parentSession?: string
}

/** The marker `sessionStateKey` puts between a session id and a subagent's agent id (session_store.ts AGENT_SALT_SEPARATOR; not imported, to keep that module out of the hook path). */
const AGENT_KEY_MARKER = ':agent:'

export interface CachedSkillInfo {
  readonly name: string
  readonly bodyLen: number
  readonly compactLen: number
  readonly hasMarker: boolean
  readonly compactStale: boolean | null
  readonly hitCount: number
  readonly ageMs: number
  /** Source file of the stored body this entry names; null when none was recorded. */
  readonly sourcePath?: string | null
}

export function skillOutputsDir(): string {
  if (_skillOutputsDirOverride) return _skillOutputsDirOverride
  return resolve(dataDir(), SKILLS_OUTPUT_SUBDIR)
}

// The on-disk source directory where Claude Code installs skills, one dir per skill containing a SKILL.md. Resolved through claudeConfigDir() rather than a bare homedir() because Claude Code installs skills under `$CLAUDE_CONFIG_DIR` when that is set, and lazily so a test override (or spy) takes effect per call. This is the install location, distinct from skillOutputsDir() which is token-goat's body cache.
function skillsSourceDir(): string {
  if (_skillsSourceDirOverride) return _skillsSourceDirOverride
  return resolve(claudeConfigDir(), 'skills')
}

async function ensureSkillsDir(): Promise<void> {
  try {
    ensureDirSync(skillOutputsDir())
  } catch {
    // already exists
  }
}

export function contentHash(content: string): string {
  return shortFingerprint(content)
}

const UUID_SHAPED_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Keeps the first 16 safe characters of the id, as it always has, for ids that fit in that space and for UUIDs. Any other id is keyed by a digest of the whole id: two long ids that share their first 16 characters must not share a fragment, or one session's skill reads as loaded by the other.
function safeSessionFragment(sessionId: string): string {
  let result = ''
  for (const c of sessionId) {
    if (result.length >= 16) break
    if (/[a-zA-Z0-9_-]/.test(c)) {
      result += c
    }
  }
  const fitsFragment = sessionId.length <= 16 && [...sessionId].every((c) => /[a-zA-Z0-9_-]/.test(c))
  if (fitsFragment || UUID_SHAPED_SESSION_ID.test(sessionId)) return result.slice(0, 16)
  return shortFingerprint(sessionId)
}

export function safeSkillName(skillName: string): string | null {
  if (!skillName || skillName.length > 128) return null
  if (!/^[A-Za-z0-9_:-]+$/.test(skillName)) return null
  return skillName.replace(/[^a-zA-Z0-9_:-]/g, '_')
}

/** Return a filename-safe version of a skill name: colons are invalid on Windows and must be replaced. Used for all on-disk compact file paths so store/get/list always agree. Substitutes ':' for '~' rather than '_': '~' falls outside safeSkillName's allowed charset (A-Za-z0-9_:-), so it can never occur in a name that reaches this function, making the substitution truly injective — a literal '_' is left untouched and can never collide with a colon-derived '~'. (A prior '_' + discriminator-suffix scheme was not injective: 'test:a' and 'test_an' both produced 'test_an'.) */
function sanitizeSkillId(name: string): string {
  return name.replace(/:/g, '~')
}

function sessionSkillPrefix(sessionId: string, skillName: string): string {
  const safeSession = safeSessionFragment(sessionId)
  return `${safeSession}-${sanitizeSkillId(skillName)}-`
}

export function outputIdFor(sessionId: string, skillName: string, contentSha: string): string {
  return `${sessionSkillPrefix(sessionId, skillName)}${contentSha}`
}

/** Whether a stored output or load record id is the one `outputIdFor` makes for this session: the whole id is compared, so session `dev` never takes the entries of session `dev-one`. A record with no content hash falls back to the session-and-skill prefix. */
function idBelongsToSession(id: string, safeSession: string, skillName: string, contentSha: string | undefined): boolean {
  const prefix = `${safeSession}-${sanitizeSkillId(skillName)}-`
  return contentSha ? id === `${prefix}${contentSha}` : id.startsWith(prefix)
}

/** File extension of a session load record: see {@link SkillLoadRecord}. */
const LOAD_RECORD_EXT = '.load'

/** One session's load of a skill whose body another session already stored. storeOutput keeps one copy of an identical body across sessions, so the second session's load writes this record under its own outputId instead of a second body. Without it the second session had no entry carrying its own fragment, and the reload deny, which asks "did this session load the skill", fired only in the first session that ever loaded it. */
interface SkillLoadRecord {
  readonly loadId: string
  readonly skillName: string
  readonly contentSha: string
  readonly bodyOutputId: string
  readonly bodyBytes: number
  readonly ts: number
}

function readLoadRecordsSync(dir: string): SkillLoadRecord[] {
  const records: SkillLoadRecord[] = []
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return records
  }
  for (const file of files) {
    if (!file.endsWith(LOAD_RECORD_EXT)) continue
    try {
      const parsed = JSON.parse(readFileSync(resolve(dir, file), 'utf-8')) as Omit<SkillLoadRecord, 'loadId'>
      if (typeof parsed.skillName !== 'string' || typeof parsed.bodyOutputId !== 'string') continue
      records.push({ ...parsed, loadId: file.slice(0, -LOAD_RECORD_EXT.length) })
    } catch {
      continue
    }
  }
  return records
}

/** Every load of *name* by the session whose safe fragment is *safeSession*, as `{ bodyBytes, ts }`: the session's own stored outputs, plus its load records whose shared body is still stored. A record whose body was evicted is not a load this session can recall, so it is skipped rather than reported. */
async function sessionLoads(safeSession: string, name: string): Promise<Array<{ bodyBytes: number; ts: number }>> {
  const metas = await listOutputs()
  const own = metas.filter(m => m.skillName === name && idBelongsToSession(m.outputId, safeSession, name, m.contentSha))
  const storedIds = new Set(metas.map(m => m.outputId))
  const recorded = readLoadRecordsSync(skillOutputsDir()).filter(
    r => r.skillName === name && idBelongsToSession(r.loadId, safeSession, name, r.contentSha) && storedIds.has(r.bodyOutputId),
  )
  return [...own, ...recorded].map(e => ({ bodyBytes: e.bodyBytes, ts: e.ts }))
}

// Yields [index, trimmed-line] for every line of `lines` outside a fenced code block (fence lines themselves and everything between a pair of them are skipped). Shared by every heading/marker scanner below so the fence-toggle logic can't drift between them.
function* contentLineEntries(lines: string[]): Generator<[index: number, stripped: string]> {
  let inCodeBlock = false
  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i]!.trim()
    if (isCodeFenceDelimiter(stripped)) {
      inCodeBlock = !inCodeBlock
      continue
    }
    if (!inCodeBlock) yield [i, stripped]
  }
}

// Returns the ATX heading level (1-6) for `stripped` if it is a heading line with a non-empty title, or 0 otherwise. Shared by extractNamedSection's heading matcher and collectSectionBody's boundary check so both agree on what counts as a heading.
function headingLevel(stripped: string): number {
  const match = stripped.match(/^(#{1,6}) (.*)$/)
  if (!match) return 0
  return match[2]!.trim() ? match[1]!.length : 0
}

// Collects `lines` from `startIdx` up to (not including) the next heading whose level is <= `matchedLevel` and isn't itself inside a fenced code block, so an H2 section still contains its H3 children while stopping at the next H2 or H1. Shared by extractNamedSection/extractChecklistSection, whose "gather this section's body" loops were otherwise byte-identical apart from the start index.
function collectSectionBody(lines: string[], startIdx: number, matchedLevel: number): string[] {
  const bodyLines: string[] = []
  let inBodyCodeBlock = false
  for (let j = startIdx; j < lines.length; j++) {
    const stripped = lines[j]!.trim()
    if (isCodeFenceDelimiter(stripped)) {
      inBodyCodeBlock = !inBodyCodeBlock
    }
    if (!inBodyCodeBlock) {
      const level = headingLevel(stripped)
      if (level >= 1 && level <= matchedLevel) break
    }
    bodyLines.push(lines[j]!)
  }
  return bodyLines
}

export function extractCompactFromMarker(body: string): string | null {
  if (!body || !body.includes(COMPACT_END_MARKER)) {
    return null
  }

  const lines = body.split('\n')
  for (const [i, stripped] of contentLineEntries(lines)) {
    if (stripped === COMPACT_END_MARKER) {
      const preMarker = lines.slice(0, i).join('\n').trim()
      return preMarker || null
    }
  }

  return null
}

export function extractH2Headings(body: string): string[] {
  if (!body) return []

  const headings: string[] = []
  for (const [, stripped] of contentLineEntries(body.split('\n'))) {
    if (stripped.startsWith('## ') && stripped.length > 3) {
      headings.push(stripped.slice(3).trim())
    }
  }

  return headings
}

export function extractAllHeadings(body: string, maxLevel: number = 3): Array<[level: number, title: string]> {
  if (!body) return []

  const headings: Array<[number, string]> = []
  for (const [, stripped] of contentLineEntries(body.split('\n'))) {
    if (!stripped.startsWith('#')) continue

    const level = stripped.length - stripped.replace(/^#+/, '').length
    if (level < 2 || level > maxLevel) {
      continue
    }

    const title = stripped.slice(level).trim()
    if (title) {
      headings.push([level, title])
    }
  }

  return headings
}

function hasLiteralSkillHeading(lines: string[], candidate: string): boolean {
  const wanted = stripLower(candidate)
  for (const [, stripped] of contentLineEntries(lines)) {
    const level = headingLevel(stripped)
    if (level >= 1 && level <= 3 && stripLower(stripped.slice(level)) === wanted) return true
  }
  return false
}

export function extractNamedSection(body: string, heading: string): string | null {
  if (!body || !heading) return null

  const lines = body.split('\n')
  const [baseHeading, ordinal] = parseSkillSectionSpec(heading, (candidate) =>
    hasLiteralSkillHeading(lines, candidate),
  )
  const headingLower = stripLower(baseHeading)

  let matchCount = 0
  let startIdx = -1
  let matchedLevel = 0

  for (const [i, stripped] of contentLineEntries(lines)) {
    const level = headingLevel(stripped)
    if (level >= 1 && level <= 3) {
      const headingText = stripLower(stripped.slice(level))
      if (headingText === headingLower) {
        matchCount++
        if (matchCount === ordinal) {
          startIdx = i + 1
          matchedLevel = level
          break
        }
      }
    }
  }

  if (startIdx === -1) return null

  const text = collectSectionBody(lines, startIdx, matchedLevel).join('\n').trim()
  return text || null
}

export function extractChecklistSection(body: string): string | null {
  if (!body) return null

  const checklistHeadings = ['checklist', 'check list', 'to-do', 'todo']
  const lines = body.split('\n')

  let bestPriority = checklistHeadings.length
  let bestStart = -1

  for (const [i, stripped] of contentLineEntries(lines)) {
    if (stripped.startsWith('## ') && stripped.length > 3) {
      const headingText = stripLower(stripped.slice(3))
      for (let p = 0; p < checklistHeadings.length; p++) {
        if (headingText.startsWith(checklistHeadings[p]!)) {
          if (p < bestPriority) {
            bestPriority = p
            bestStart = i
          }
          break
        }
      }
    }
  }

  if (bestStart === -1) return null

  const bodyLines = collectSectionBody(lines, bestStart + 1, 2)
  let text = bodyLines.join('\n').trim()
  const maxChars = 2000
  if (text.length > maxChars) {
    const cut = maxChars - 1
    text = safeSlice(text, cut).trimEnd() + '…'
  }

  return text || null
}

export async function listOutputs(): Promise<SkillMeta[]> {
  try {
    const dir = skillOutputsDir()
    const entries = await fs.readdir(dir, { withFileTypes: true })
    const metas: SkillMeta[] = []

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.meta')) {
        continue
      }

      try {
        const content = await fs.readFile(resolve(dir, entry.name), 'utf-8')
        const meta = JSON.parse(content) as SkillMeta
        metas.push(meta)
      } catch {
        continue
      }
    }

    return metas
  } catch {
    return []
  }
}

/** Return true when a skill body for *skillName* was already cached under *sessionId* earlier this session (a stored outputId carries this session's fragment and name). The pre-skill hook uses this to advise recall over a wasteful full re-load. A body another session stored first counts through this session's load record (see {@link SkillLoadRecord}), so the dedup no longer hides a load. */
export async function hasSessionOutput(sessionId: string, skillName: string): Promise<boolean> {
  return (await sessionLoadedAt(sessionId, skillName)) !== null
}

/** Unix-ms of the newest load of *skillName* recorded for *sessionId*, or null when none (or on a read failure). */
export async function sessionLoadedAt(sessionId: string, skillName: string): Promise<number | null> {
  try {
    const name = safeSkillName(skillName)
    if (!sessionId || !name) return null
    // Exact match on the stored skillName field (not a filename-derived prefix): a shorter name ('ralph-loop') must not match a differently-named skill whose outputId starts with the same text ('ralph-loop-extended').
    const loads = await sessionLoads(safeSessionFragment(sessionId), name)
    return loads.length > 0 ? Math.max(...loads.map((e) => e.ts)) : null
  } catch {
    return null
  }
}

/** Byte size of the body that a same-session re-load of *skillName* would have re-injected, or null if no matching cached output exists. Mirrors {@link hasSessionOutput}'s session+name matching exactly (same fields, same `.startsWith` prefix check) so the two never disagree on whether a match exists -- this just also returns the counterfactual byte count instead of a bare boolean. `bodyBytes` on the stored meta is the full pre-truncation size (see storeOutput), i.e. the real re-injection cost, not the on-disk cap. When multiple matches exist (e.g. the skill was reloaded with different content this session), the most recently stored one is used, since that is the body a fresh re-load would actually be recalling. */
export async function sessionOutputBodyBytes(sessionId: string, skillName: string): Promise<number | null> {
  try {
    if (!sessionId) return null
    const name = safeSkillName(skillName)
    if (!name) return null
    const matches = await sessionLoads(safeSessionFragment(sessionId), name)
    if (matches.length === 0) return null
    matches.sort((a, b) => b.ts - a.ts)
    return matches[0]!.bodyBytes
  } catch {
    return null
  }
}

export async function findCrossSessionEntry(skillName: string, contentSha: string): Promise<SkillMeta | null> {
  const name = safeSkillName(skillName)
  if (!name || !contentSha) return null

  try {
    const metas = await listOutputs()
    for (const meta of metas) {
      if (meta.skillName !== name || meta.contentSha !== contentSha) {
        continue
      }

      const dir = skillOutputsDir()
      const bodyPath = resolve(dir, `${meta.outputId}.txt`)

      try {
        const bodyExists = await fs
          .access(bodyPath)
          .then(() => true)
          .catch(() => false)

        if (bodyExists) {
          return meta
        }
      } catch {
        continue
      }
    }
  } catch {
    return null
  }

  return null
}

let lastStoreTs = 0

/** Date.now(), but strictly after the previous store in this process: listSkills keeps the newest version of a skill by ts, and two versions stored in one millisecond otherwise tie and fall back to directory order. */
function nextStoreTs(): number {
  lastStoreTs = Math.max(Date.now(), lastStoreTs + 1)
  return lastStoreTs
}

export async function storeOutput(
  sessionId: string,
  skillName: string,
  body: string,
  opts?: { sourcePath?: string }
): Promise<SkillMeta | null> {
  try {
    await ensureSkillsDir()

    const name = safeSkillName(skillName)
    if (!name) return null

    // A load that went through is listed as a loaded skill, so its refusal record is no longer needed.
    clearRefusedSkill(sessionId, skillName)
    const sha = contentHash(body)
    const outId = outputIdFor(sessionId, skillName, sha)
    const dir = skillOutputsDir()
    const ts = nextStoreTs()
    const existing = await findCrossSessionEntry(skillName, sha)
    if (existing) {
      // The body is already stored, by this session or another. Another session's copy is reused, and this session records its own load of it so the reload deny sees this session loaded the skill.
      if (sessionId) {
        // This session's own earlier copy is stamped again, so the reload rule tells this load from one before a compaction.
        const own = existing.outputId === outId
        const stamped: SkillMeta = { ...existing, ts }
        const record: Omit<SkillLoadRecord, 'loadId'> | SkillMeta = own
          ? stamped
          : { skillName: name, contentSha: sha, bodyOutputId: existing.outputId, bodyBytes: Buffer.byteLength(body, 'utf-8'), ts }
        await atomicWriteText(resolve(dir, outId + (own ? '.meta' : LOAD_RECORD_EXT)), JSON.stringify(record, null, 2))
        return own ? stamped : existing
      }
      return existing
    }

    // bodyBytes is deliberately the RAW pre-redaction size, not what actually lands on disk: it feeds sessionOutputBodyBytes, whose only consumer (preSkillHandler's session_hint deny credit) prices "the load that didn't happen" -- and a real reload's live path (postSkillHandler below) hands the model the raw body unredacted, never the cached copy. Sizing this off the redacted length would understate that counterfactual whenever a secret was actually stripped.
    const bodyBytes = Buffer.byteLength(body, 'utf-8')
    const truncated = bodyBytes > 256 * 1024

    // Defense-in-depth funnel, mirroring disk_cache.ts's storeBlob(): redact before this body ever reaches disk. Fail-safe, not fail-open -- if the redaction pass itself throws, this propagates to the function's own outer try/catch below, which returns null without having written anything, exactly like every other failure path here (oversized name, write error).
    const redactedBody = redactSecrets(body)
    if (redactedBody.count > 0) recordStat('secret_redacted', 0, redactedBody.count, undefined, SKILLS_OUTPUT_SUBDIR)

    // Truncate the redacted text, not the raw body: truncating raw text first and redacting the slice afterward could cut a secret pattern in half at the boundary and leave the remaining fragment unmatched.
    let storedBody = redactedBody.text
    if (truncated) {
      const buf = Buffer.from(redactedBody.text, 'utf-8')
      let truncStart = Math.max(0, buf.length - 262144)

      // If truncStart is in the middle of a UTF-8 character, find a safe boundary.
      if (truncStart < buf.length) {
        const byte = buf[truncStart]!

        // If this is a continuation byte (10xxxxxx), we're in the middle of a character.
        if ((byte & 0xC0) === 0x80) {
          // Walk backward to find the start of this character.
          let charStart = truncStart - 1
          while (charStart >= 0 && (buf[charStart]! & 0xC0) === 0x80) {
            charStart--
          }

          if (charStart >= 0) {
            // Determine the character length from the leading byte.
            const leadByte = buf[charStart]!
            let charLen = 1
            if ((leadByte & 0x80) === 0) charLen = 1        // 0xxxxxxx (ASCII)
            else if ((leadByte & 0xE0) === 0xC0) charLen = 2   // 110xxxxx
            else if ((leadByte & 0xF0) === 0xE0) charLen = 3   // 1110xxxx
            else if ((leadByte & 0xF8) === 0xF0) charLen = 4   // 11110xxx
            
            // Skip this partial character by advancing to the next one.
            truncStart = charStart + charLen
          }
        }
      }

      const truncBuf = buf.slice(truncStart)
      storedBody = truncBuf.toString('utf-8')
    }
    await atomicWriteText(resolve(dir, `${outId}.txt`), storedBody)

    const meta: SkillMeta = {
      outputId: outId,
      skillName: name,
      contentSha: sha,
      bodyBytes,
      ts,
      truncated,
      sourcePath: opts?.sourcePath || '',
      ...(sessionId.includes(AGENT_KEY_MARKER) ? { parentSession: safeSessionFragment(sessionId.slice(0, sessionId.indexOf(AGENT_KEY_MARKER))) } : {}),
    }

    await atomicWriteText(resolve(dir, `${outId}.meta`), JSON.stringify(meta, null, 2))

    pruneSkillOutputs()

    return meta
  } catch {
    return null
  }
}

export async function storeCompact(
  sessionId: string,
  skillName: string,
  compactText: string,
  sourceSha?: string
): Promise<void> {
  try {
    await ensureSkillsDir()

    const name = safeSkillName(skillName)
    if (!name) return

    const safeSession = safeSessionFragment(sessionId)
    const fileId = `${safeSession}@${sanitizeSkillId(name)}@compact`
    const dir = skillOutputsDir()

    // Same funnel as storeOutput above: this slice is extracted from the same raw body (extractCompactFromMarker) and gets inlined straight into a model-visible hook reply by preSkillHandler's oversized-first-load path, so it needs the same redaction storeOutput's persisted body gets. Redact before prepending the source_sha marker, so the marker itself (a content hash, not secret-shaped) is never a redaction target.
    const redacted = redactSecrets(compactText)
    if (redacted.count > 0) recordStat('secret_redacted', 0, redacted.count, undefined, SKILLS_OUTPUT_SUBDIR)

    let text = redacted.text
    if (sourceSha) {
      text = `<!-- source_sha: ${sourceSha.slice(0, 12)} -->\n${text}`
    }

    await atomicWriteText(resolve(dir, fileId), text)
  } catch {
    // fail-soft
  }
}

export async function getCompact(sessionId: string, skillName: string): Promise<string | null> {
  try {
    const name = safeSkillName(skillName)
    if (!name) return null

    const safeSession = safeSessionFragment(sessionId)
    const fileId = `${safeSession}@${sanitizeSkillId(name)}@compact`
    const dir = skillOutputsDir()
    const path = resolve(dir, fileId)

    try {
      const text = await fs.readFile(path, 'utf-8')
      return text.trim() ? text : null
    } catch {
      return null
    }
  } catch {
    return null
  }
}

// Exact '@'-delimited compact-cache suffix for a skill name, or null if the name is invalid. '@' cannot occur in a sanitized name (outside safeSkillName's charset), so matching this exact suffix (not a raw substring) can never match a differently-named skill whose sanitized name merely ends with this one's text (e.g. name 'loop' must not match a stored file for 'ralph-loop'). Shared by getCompactAnySessionSync so the collision-safe matching logic can't drift between the two.
function compactSessionSuffix(skillName: string): string | null {
  const name = safeSkillName(skillName)
  return name ? `@${sanitizeSkillId(name)}@compact` : null
}

function matchesCompactSuffix(entryName: string, isFile: boolean, suffix: string): boolean {
  return isFile && entryName.endsWith('@compact') && entryName.endsWith(suffix)
}

// Synchronous lookup for the hot pre-read path: first non-empty cached compact body for a skill across sessions, or null.
export function getCompactAnySessionSync(skillName: string): string | null {
  try {
    const suffix = compactSessionSuffix(skillName)
    if (!suffix) return null
    const dir = skillOutputsDir()
    const entries = readdirSync(dir, { withFileTypes: true })
    const candidates: Array<{ file: string; mtimeMs: number }> = []
    for (const entry of entries) {
      if (!matchesCompactSuffix(entry.name, entry.isFile(), suffix)) continue
      const file = resolve(dir, entry.name)
      try {
        candidates.push({ file, mtimeMs: statSync(file).mtimeMs })
      } catch {
        continue
      }
    }
    // Newest first: readdir order is not chronological, so an older session's compact must not shadow a newer one.
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const candidate of candidates) {
      try {
        const text = readFileSync(candidate.file, 'utf-8')
        if (text.trim()) return text
      } catch {
        continue
      }
    }
    return null
  } catch {
    return null
  }
}

// Extract the source SHA from a cached compact's embedded comment (<!-- source_sha: <sha12> -->), returning the 12-char hex string or null if not found.
export function extractSourceShaFromCompact(compactText: string): string | null {
  if (!compactText) return null
  const match = compactText.match(/<!--\s*source_sha:\s*([a-f0-9]{12})\s*-->/)
  return match ? match[1]! : null
}

// Determine staleness: return true if compact is stale, false if fresh, null if indeterminate (no compact, no source SHA in it, or body can't be resolved).
export function isCompactStale(compactText: string | null, skillName: string, currentBodySha: string): boolean | null {
  if (!compactText) return null
  const embeddedSha = extractSourceShaFromCompact(compactText)
  if (!embeddedSha) return null
  const currentSha = currentBodySha.slice(0, 12)
  return embeddedSha !== currentSha
}

// Read or create hit count sidecar for a skill (<skillOutputsDir>/<sanitizeSkillId(name)>.hits), returning {count, lastTs}. Routes skillName through safeSkillName like every other cache-writing path in this file, so a name with characters unsafe for a filename (or a scoped name like 'apps/web:deploy') can't bypass validation and produce a cache key inconsistent with storeOutput/storeCompact.
export async function readSkillHits(skillName: string): Promise<{ count: number; lastTs: number }> {
  try {
    const name = safeSkillName(skillName)
    if (!name) return { count: 0, lastTs: 0 }
    const dir = skillOutputsDir()
    const hitsFile = resolve(dir, `${sanitizeSkillId(name)}.hits`)
    const content = await fs.readFile(hitsFile, 'utf-8').catch(() => null)
    if (content) {
      const parsed = JSON.parse(content) as { count: number; lastTs: number }
      return parsed
    }
  } catch {
    // ignore
  }
  return { count: 0, lastTs: 0 }
}

// Exclusive lock for incrementSkillHit's read-modify-write, so two concurrent processes/sessions incrementing the same skill's hit count at once can't both read the same pre-increment count and silently drop one hit. Directory creation is atomic on both POSIX and Windows, so an mkdir-based lock doubles as a cross-process mutex: the loser gets EEXIST.
//
// The retry budget must comfortably outlast a legitimately-held (non-stale) lock, not just a crashed one: under N-way same-process contention, a caller can be queued behind up to N-1 other callers' full critical sections before it ever gets a turn. A budget sized only for "wait out a slow disk op" (previously 20 attempts * 5ms = 100ms) can exhaust while the holder is still doing legitimate work, sending the caller down the unlocked fallback path below and reintroducing the exact lost-update race the lock exists to prevent -- reproduced directly via tests/skill_cache.test.ts's 5-way concurrency regression test under load. Sizing the budget to match SKILL_HIT_LOCK_STALE_MS means a caller only gives up once it has waited at least as long as it would take to detect and reclaim a genuinely abandoned lock, so ordinary contention (any number of legitimate concurrent holders finishing in bounded time) is never mistaken for exhaustion.
const SKILL_HIT_LOCK_RETRY_MS = 5
const SKILL_HIT_LOCK_STALE_MS = 5000
const SKILL_HIT_LOCK_MAX_ATTEMPTS = Math.ceil(SKILL_HIT_LOCK_STALE_MS / SKILL_HIT_LOCK_RETRY_MS)

// In-process mutex, keyed by lockPath: serializes concurrent callers within THIS process before any of them touch the filesystem-based lock below. That lock's staleness check (comparing the lock directory's mtime against SKILL_HIT_LOCK_STALE_MS) exists to arbitrate between separate OS processes and recover one that crashed mid-hold -- it is inherently a wall-clock heuristic. Two same-process callers polling that same heuristic against each other is a false positive waiting to happen: under severe CPU contention (many parallel test workers, a loaded CI box) this process can be scheduled off the CPU long enough that a live in-process holder's own critical section looks "stale" to another in-process waiter, letting that waiter steal the lock mid-write and drop the first caller's increment -- reproduced directly by tests/skill_cache.test.ts's 5-way concurrency regression test under full-suite load. Routing same-process callers through this queue first means they never reach that wall-clock check against each other at all: plain JS promise chaining orders them deterministically no matter how delayed the underlying I/O or timers get. Cross-process contention (the case the mkdir lock actually exists for) is untouched -- this only removes the false-positive path this process can hit against itself.
const inProcessHitLockQueues = new Map<string, Promise<unknown>>()

function runExclusiveInProcess<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prior = inProcessHitLockQueues.get(key) ?? Promise.resolve()
  const run = prior.then(fn, fn)
  // Swallow rejection in the queued tail so a failed caller never wedges the next one behind it; the real result/rejection still flows to this call's own caller via `run`.
  inProcessHitLockQueues.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

// Acquires the lock directory for hitsFile, reclaiming a lock older than SKILL_HIT_LOCK_STALE_MS as abandoned (left behind by a crashed process) instead of wedging future increments forever. Returns false once every retry is exhausted so the caller can fall back to an unlocked increment rather than dropping the hit -- see incrementSkillHit.
async function acquireSkillHitLock(lockPath: string): Promise<boolean> {
  for (let attempt = 0; attempt < SKILL_HIT_LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      await fs.mkdir(lockPath)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return false
      try {
        const st = await fs.stat(lockPath)
        if (Date.now() - st.mtimeMs > SKILL_HIT_LOCK_STALE_MS) {
          await fs.rmdir(lockPath).catch(() => {})
          continue
        }
      } catch {
        // Lock vanished between the failed mkdir and this stat -- retry immediately.
        continue
      }
      await new Promise((r) => setTimeout(r, SKILL_HIT_LOCK_RETRY_MS))
    }
  }
  return false
}

// Increment hit count sidecar for a skill. Same safeSkillName routing as readSkillHits. The read-modify-write is guarded by acquireSkillHitLock; if the lock can't be acquired, the increment is skipped rather than falling back to an unprotected read-modify-write -- see acquireSkillHitLock's TOCTOU rationale below.
export async function incrementSkillHit(skillName: string): Promise<void> {
  try {
    const name = safeSkillName(skillName)
    if (!name) return
    await ensureSkillsDir()
    const dir = skillOutputsDir()
    const hitsFile = resolve(dir, `${sanitizeSkillId(name)}.hits`)
    const lockPath = `${hitsFile}.lock`
    await runExclusiveInProcess(lockPath, async () => {
      const locked = await acquireSkillHitLock(lockPath)
      // If the lock could not be acquired (another holder never released it, or the mkdir/rmdir pair raced on a filesystem where directory deletion isn't instantly visible to a subsequent create -- observed on Windows), skip the increment rather than falling back to an unprotected read-modify-write: that fallback was the exact TOCTOU race the lock exists to prevent, just gated behind a rarer trigger.
      if (!locked) return
      try {
        const hits = await readSkillHits(name)
        hits.count++
        hits.lastTs = Date.now()
        await atomicWriteText(hitsFile, JSON.stringify(hits, null, 2))
      } finally {
        await fs.rmdir(lockPath).catch(() => {})
      }
    })
  } catch {
    // fail-soft
  }
}

// Format age in milliseconds as human-readable string (e.g., "5m", "2h", "1d").
export function formatAge(ageMs: number): string {
  const s = Math.floor(ageMs / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  return `${d}d`
}

/** A listed skill entry: a stored .meta, or a load record whose shared body is stored under `bodyOutputId`. */
type ListedSkill = SkillMeta & { readonly bodyOutputId?: string }

export async function listSkills(sessionId?: string): Promise<CachedSkillInfo[]> {
  try {
    // Sort newest-first before the dedup pass below: fs.readdir's returned order is filesystem-dependent (commonly filename order, not chronological), and the outputId's sha suffix is unrelated to recency. Without this sort, the dedup-by-first-seen loop below could pick an arbitrary older version of a multiply-cached skill instead of the newest.
    const stored = await listOutputs()
    const storedIds = new Set(stored.map((m) => m.outputId))
    // A session that loaded another session's stored body has a load record and no .meta: list it as its own entry, as sessionLoads counts it.
    const loadEntries: ListedSkill[] = readLoadRecordsSync(skillOutputsDir())
      .filter((r) => storedIds.has(r.bodyOutputId))
      .map((r) => ({ outputId: r.loadId, skillName: r.skillName, contentSha: r.contentSha, bodyBytes: r.bodyBytes, ts: r.ts, truncated: false, bodyOutputId: r.bodyOutputId }))
    const metas: ListedSkill[] = [...stored, ...loadEntries].sort((a, b) => b.ts - a.ts)
    const results: CachedSkillInfo[] = []
    const seen = new Set<string>()

    for (const meta of metas) {
      // Boundary-checked prefix match (the trailing '-' matters): without it, a session id whose safe fragment is a strict string-prefix of another session's fragment (e.g. 'sess-a' vs 'sess-ab') would conflate the two -- 'sess-ab-skill-sha'.startsWith('sess-a') is true even though they're different sessions. Mirrors hasSessionOutput's identical guard.
      if (sessionId && !idBelongsToSession(meta.outputId, safeSessionFragment(sessionId), meta.skillName, meta.contentSha)) {
        continue
      }

      if (seen.has(meta.skillName)) continue
      seen.add(meta.skillName)

      const dir = skillOutputsDir()
      // Recover the session fragment by stripping the known '-<name>-<sha>' suffix from the tail of outputId, rather than splitting on the first hyphen: a session id's safe fragment (up to 16 chars of [a-zA-Z0-9_-]) commonly contains its own hyphens (e.g. a UUID), so splitting on the first '-' truncated the fragment early and desynced compactFileId from the path storeCompact actually wrote.
      const sanitizedName = sanitizeSkillId(meta.skillName)
      const outputSuffix = `-${sanitizedName}-${meta.contentSha}`
      const safeSession = meta.outputId.endsWith(outputSuffix)
        ? meta.outputId.slice(0, meta.outputId.length - outputSuffix.length)
        : safeSessionFragment(meta.outputId.split('-')[0]!)
      const compactFileId = `${safeSession}@${sanitizedName}@compact`

      let compactLen = 0
      let compactText = ''
      try {
        const stat = await fs.stat(resolve(dir, compactFileId))
        compactLen = stat.size
        compactText = await fs.readFile(resolve(dir, compactFileId), 'utf-8').catch(() => '')
      } catch {
        compactLen = 0
      }

      const hasMarker = extractCompactFromMarker(
        await fs.readFile(resolve(dir, `${meta.bodyOutputId ?? meta.outputId}.txt`), 'utf-8').catch(() => '')
      ) !== null

      const compactStale = isCompactStale(compactText, meta.skillName, meta.contentSha)
      const { count: hitCount } = await readSkillHits(meta.skillName)
      const ageMs = Date.now() - meta.ts

      results.push({
        name: meta.skillName,
        bodyLen: meta.bodyBytes,
        compactLen,
        hasMarker,
        compactStale,
        hitCount,
        ageMs,
        sourcePath: meta.sourcePath || stored.find((s) => s.outputId === meta.bodyOutputId)?.sourcePath || null,
      })
    }

    return results
  } catch {
    return []
  }
}

export async function getAllCachedSkills(sessionId?: string): Promise<CachedSkillInfo[]> {
  return listSkills(sessionId)
}

/** Where a skill file is looked for: the project directory of the caller (the process directory when absent) and the session whose stored entry is preferred. */
export interface SkillPathContext {
  readonly cwd?: string | null
  readonly sessionId?: string
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/** The stored body file of a stored entry: the text `storeOutput` kept, for a skill whose own file is unknown or gone. */
function storedBodyPath(meta: SkillMeta): string {
  return resolve(skillOutputsDir(), `${meta.outputId}.txt`)
}

/** The stored entries of `name` that `sessionId` loaded (its own, plus the shared bodies its load records point at), newest first. */
async function sessionEntries(metas: readonly SkillMeta[], sessionId: string | undefined, name: string): Promise<SkillMeta[]> {
  if (!sessionId) return []
  const safeSession = safeSessionFragment(sessionId)
  const own = metas.filter((m) => m.skillName === name && idBelongsToSession(m.outputId, safeSession, name, m.contentSha))
  const byId = new Map(metas.map((m) => [m.outputId, m]))
  const shared: SkillMeta[] = []
  for (const r of readLoadRecordsSync(skillOutputsDir())) {
    if (r.skillName !== name || !idBelongsToSession(r.loadId, safeSession, name, r.contentSha)) continue
    const body = byId.get(r.bodyOutputId)
    if (body !== undefined) shared.push(body)
  }
  return [...own, ...shared].sort((a, b) => b.ts - a.ts)
}

/** Resolve the file `skill-body`, `skill-compact` and `skill-section` read for `skillName`: this project's and the installed skill folders first, then the entry this session stored, then the newest stored entry whose file still exists, then a stored body. Another project's file of the same name is never taken ahead of this project's. */
export async function getSkillFilePath(skillName: string, ctx: SkillPathContext = {}): Promise<string | null> {
  try {
    const name = safeSkillName(skillName)
    if (!name) return null

    // The on-disk skill install at ~/.claude/skills/<name>/SKILL.md, or Copilot CLI's project/personal skill roots (e.g. ~/.copilot/skills/<name>/SKILL.md), so skill-compact/skill-body/skill-section resolve for any installed skill even when it was never loaded via the Skill hook this session.
    const claudePath = await installedSkillPath(name)
    if (claudePath) return claudePath
    const copilotPath = await copilotSkillPath(name, ctx.cwd ?? process.cwd())
    if (copilotPath) return copilotPath

    const metas = await listOutputs()
    const own = await sessionEntries(metas, ctx.sessionId, name)
    // A subagent's copy is stored under its own key; the parent's command, run without the agent id, still prefers it over another session's copy.
    const parentFragment = ctx.sessionId ? safeSessionFragment(ctx.sessionId) : undefined
    const byAgents = parentFragment === undefined ? [] : metas.filter((m) => m.skillName === name && m.parentSession === parentFragment).sort((a, b) => b.ts - a.ts)
    const mine = [...own, ...byAgents]
    const newest = metas.filter((m) => m.skillName === name).sort((a, b) => b.ts - a.ts)
    for (const meta of [...mine, ...newest]) {
      if (meta.sourcePath && (await fileExists(meta.sourcePath))) return meta.sourcePath
    }
    for (const meta of [...mine, ...newest]) {
      const body = storedBodyPath(meta)
      if (await fileExists(body)) return body
    }
    return null
  } catch {
    return null
  }
}

/** True when two skill file paths name the same file, folding case where the filesystem does. */
export function sameSkillPath(a: string, b: string): boolean {
  return foldPath(resolve(a)) === foldPath(resolve(b))
}

/** True when `skill-body <name>` run from `cwd` by `sessionId` would print the skill that session loaded: the path it resolves is that entry's own file or its stored body. A refusal that points at a recall command asks this first, because a command that prints another skill of the same name is worse than none. */
export async function skillRecallPrintsLoaded(sessionId: string, skillName: string, cwd: string | null): Promise<boolean> {
  try {
    const name = safeSkillName(skillName)
    if (!name) return false
    const loaded = (await sessionEntries(await listOutputs(), sessionId, name))[0]
    if (loaded === undefined) return false
    const resolved = await getSkillFilePath(name, { cwd, sessionId })
    if (resolved === null) return false
    const same = sameSkillPath
    if ((loaded.sourcePath !== undefined && loaded.sourcePath !== '' && same(resolved, loaded.sourcePath)) || same(resolved, storedBodyPath(loaded))) return true
    // An entry whose own file is gone cannot be told from the file now in reach (the same text is stored once for every project), so the file in reach is the one the skill was loaded from.
    return loaded.sourcePath !== undefined && loaded.sourcePath !== '' && !(await fileExists(loaded.sourcePath))
  } catch {
    return false
  }
}

// Resolve a `plugin:skill`-scoped name's on-disk SKILL.md via `~/.claude/plugins/installed_plugins.json`. Plugin skills live at `<installPath>/skills/<skillSlug>/SKILL.md`, where `<installPath>` (e.g. `~/.claude/plugins/cache/<marketplace>/<plugin>/<version>`) is only discoverable through this manifest -- unlike ~/.claude/skills/<name>/, there is no fixed directory shape to guess. The manifest's `plugins` map is keyed `<pluginName>@<marketplace>`, one or more entries per key (one per install scope); every entry whose plugin-name segment matches is tried until one resolves. Fails soft (null) on a missing/malformed manifest or an unmatched plugin, matching every other cache-reading path in this file.
async function resolvePluginSkillPath(pluginName: string, skillSlug: string): Promise<string | null> {
  const manifestPath = _pluginsManifestPathOverride ?? resolve(claudeConfigDir(), 'plugins', 'installed_plugins.json')
  let raw: string
  try {
    raw = await fs.readFile(manifestPath, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const plugins = (parsed as Record<string, unknown>)['plugins']
  if (typeof plugins !== 'object' || plugins === null) return null

  for (const [key, entries] of Object.entries(plugins as Record<string, unknown>)) {
    if (key !== pluginName && !key.startsWith(pluginName + '@')) continue
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null) continue
      const installPath = (entry as Record<string, unknown>)['installPath']
      if (typeof installPath !== 'string' || installPath === '') continue
      const diskPath = resolve(installPath, 'skills', skillSlug, 'SKILL.md')
      try {
        await fs.access(diskPath)
        return diskPath
      } catch {
        continue
      }
    }
  }
  return null
}

// Resolve the on-disk install path of a skill (~/.claude/skills/<name>/SKILL.md, or a plugin-scoped `plugin:skill`'s manifest-resolved path) if it exists, else null. `name` is sanitized by safeSkillName (no slash or dot), so there is no path-traversal risk. Shared by getSkillFilePath's cache-miss fallback and the Skill hook's sourcePath resolution.
export async function installedSkillPath(skillName: string): Promise<string | null> {
  const name = safeSkillName(skillName)
  if (!name) return null

  const colonIdx = name.indexOf(':')
  if (colonIdx > 0 && colonIdx < name.length - 1) {
    const pluginPath = await resolvePluginSkillPath(name.slice(0, colonIdx), name.slice(colonIdx + 1))
    if (pluginPath !== null) return pluginPath
  }

  const diskPath = resolve(skillsSourceDir(), name, 'SKILL.md')
  try {
    await fs.access(diskPath)
    return diskPath
  } catch {
    return null
  }
}

/** Suffix of a refusal record: `<session fragment>@<skill>@refused`. It is no stored output, so the reload refusal and `listSkills` never see it. */
const REFUSED_SUFFIX = '@refused'
/** How many refusal records one session keeps; the oldest go first. */
const MAX_REFUSED_PER_SESSION = 12

/** A skill whose first load was refused: the model got a slice or the headings, which a compaction takes away. */
export interface RefusedSkill {
  name: string
  sourcePath: string
  ts: number
}

function refusedPath(sessionId: string, skillName: string): string {
  return resolve(skillOutputsDir(), `${safeSessionFragment(sessionId)}@${sanitizeSkillId(skillName)}${REFUSED_SUFFIX}`)
}

/** The refusal records of `sessionId`, newest first. Sync, because the compaction manifest is built synchronously. A subagent's key has its own fragment, so a parent never lists the subagent's. */
export function listRefusedSkills(sessionId: string): RefusedSkill[] {
  const found: RefusedSkill[] = []
  try {
    const dir = skillOutputsDir()
    const prefix = `${safeSessionFragment(sessionId)}@`
    for (const file of readdirSync(dir)) {
      if (!file.startsWith(prefix) || !file.endsWith(REFUSED_SUFFIX)) continue
      try {
        const parsed = JSON.parse(readFileSync(resolve(dir, file), 'utf-8')) as Partial<RefusedSkill>
        if (typeof parsed.name === 'string' && typeof parsed.sourcePath === 'string' && typeof parsed.ts === 'number') found.push({ name: parsed.name, sourcePath: parsed.sourcePath, ts: parsed.ts })
      } catch {
        continue
      }
    }
  } catch {
    return []
  }
  return found.sort((a, b) => b.ts - a.ts)
}

/** Remember that `skillName` was refused its first load for `sessionId`. A separate record rather than `storeOutput`: a stored output would make the next load read as a reload and be refused as already loaded. Never throws: the refusal it follows must still go out. */
export async function recordRefusedSkill(sessionId: string, skillName: string, sourcePath: string): Promise<void> {
  try {
    if (!safeSkillName(skillName)) return
    await ensureSkillsDir()
    const record: RefusedSkill = { name: skillName, sourcePath, ts: nextStoreTs() }
    await atomicWriteText(refusedPath(sessionId, skillName), JSON.stringify(record))
    for (const old of listRefusedSkills(sessionId).slice(MAX_REFUSED_PER_SESSION)) {
      try {
        unlinkSync(refusedPath(sessionId, old.name))
      } catch {
        // already gone
      }
    }
  } catch {
    // fail-soft: the refusal stands, only its memory across a compaction is lost.
  }
}

function clearRefusedSkill(sessionId: string, skillName: string): void {
  try {
    unlinkSync(refusedPath(sessionId, skillName))
  } catch {
    // none recorded, or already gone
  }
}

/** Evict skill-output entries (paired .meta/.txt files, keyed by each entry's stored `ts`) beyond maxCount or older than maxAgeMs. Sync, matching prune-cache / clean-cache's synchronous CLI path (mirrors getCompactAnySessionSync's sync sibling pattern for the same reason). This directory doesn't use disk_cache.ts's generic pruneBlobs: that helper only recognizes single self-contained '<id>.json' blobs, but a skill output is a group of related files (.meta metadata + .txt body) that must be evicted together, so it needs its own eviction pass. Sidecar .hits/@compact files are left in place — they're small and self-heal via storeCompact/incrementSkillHit's own atomic writes on next access. Returns the number of evicted entries (not the number of files removed). */
export function pruneSkillOutputs(
  maxCount: number = DEFAULT_MAX_COUNT,
  maxAgeMs: number = DEFAULT_MAX_AGE_MS,
): number {
  const dir = skillOutputsDir()
  let removed = 0
  try {
    if (!existsSync(dir)) return 0
    const cutoff = Date.now() - maxAgeMs
    const entries: Array<{ outputId: string; ts: number }> = []

    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.meta')) continue
      const outputId = file.slice(0, -'.meta'.length)
      let ts: number
      try {
        const parsed = JSON.parse(readFileSync(resolve(dir, file), 'utf-8')) as SkillMeta
        ts = parsed.ts
      } catch {
        try {
          ts = statSync(resolve(dir, file)).mtimeMs
        } catch {
          continue
        }
      }
      entries.push({ outputId, ts })
    }

    const removeEntry = (outputId: string): void => {
      for (const ext of ['.meta', '.txt']) {
        try {
          unlinkSync(resolve(dir, `${outputId}${ext}`))
        } catch {
          // already gone or never existed
        }
      }
      removed++
    }

    const kept: Array<{ outputId: string; ts: number }> = []
    for (const entry of entries) {
      if (entry.ts < cutoff) {
        removeEntry(entry.outputId)
      } else {
        kept.push(entry)
      }
    }

    if (kept.length > maxCount) {
      kept.sort((a, b) => a.ts - b.ts)
      for (const entry of kept.slice(0, kept.length - maxCount)) {
        removeEntry(entry.outputId)
      }
    }

    // A refusal record has no body to share and counts toward no maximum: it goes when it has aged out.
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(REFUSED_SUFFIX)) continue
      try {
        if (statSync(resolve(dir, file)).mtimeMs < cutoff) unlinkSync(resolve(dir, file))
      } catch {
        // already gone
      }
    }

    // A session load record goes when its shared body is gone or it has aged out. It is not an entry of its own, so it neither counts toward maxCount nor adds to the returned count.
    for (const record of readLoadRecordsSync(dir)) {
      if (record.ts >= cutoff && existsSync(resolve(dir, `${record.bodyOutputId}.meta`))) continue
      try {
        unlinkSync(resolve(dir, `${record.loadId}${LOAD_RECORD_EXT}`))
      } catch {
        // already gone
      }
    }
  } catch {
    return removed
  }
  return removed
}
