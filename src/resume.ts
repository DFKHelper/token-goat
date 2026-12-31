// Single-command post-compact restoration packet. Emits a structured context bundle for token-goat resume <session_id>.
import { readFile, stat as statFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { loadBlob } from './disk_cache.js'
import { resolvedOrSelf } from './path_containment.js'
import { readDenial } from './read_deny.js'
import { AGENT_SALT_SEPARATOR, SESSIONS_SUBDIR, listSiblingSessionStates, readSessionStateFile, sessionFileStem } from './session_store.js'
import { displaySafePath, displaySafeText, normalizePath } from './paths.js'
import { neutralizeSpokenMarkers } from './injection_scan.js'
import { canQuoteArg, quotedArg, quotedArgs } from './hint_suggestion_guard.js'
import { resolveProjectRoot } from './project.js'
import { foldPath, runGitAsyncLazy, safeSlice } from './util.js'
import { getBashOutput } from './bash_output_cache.js'
import { listSkills, listRefusedSkills, extractChecklistSection } from './skill_cache.js'
import { redactSecrets } from './secret_redact.js'
import { loadConfig } from './config.js'
import type { Config } from './config_types.js'
import { closeCutFence, renderWebFetchRows } from './manifest.js'
import { fenceFileText, injectionFencingEnabled } from './untrusted_fence.js'
import { readCompactDroppedPaths } from './compact_dropped.js'

export const MAX_RESUME_TOKENS = 2000
export const MAX_RESUME_CHARS = MAX_RESUME_TOKENS * 4

/** Bound for the packet's `git diff --stat`: the packet is built inside the hook server, and a stuck git only drops that section. */
const RESUME_GIT_TIMEOUT_MS = 5000
/** Largest total of the changed-path arguments handed to `git diff --stat`; a Windows command line stops at about 32,000 characters. */
const RESUME_DIFF_ARGS_MAX_CHARS = 16_000

/** The paths `git status --porcelain=v1 -z` reports as changed: entries are `XY path`, and a rename or copy is followed by its origin as a bare entry, which is kept so the diffstat names both ends. */
function changedPathsOfStatusZ(stdout: string): string[] {
  const out: string[] = []
  const entries = stdout.split('\0')
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] ?? ''
    if (entry.length < 4) continue
    out.push(entry.slice(3))
    if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') {
      i += 1
      const origin = entries[i]
      if (origin) out.push(origin)
    }
  }
  return out
}

/** How many of a session's most recent web fetches the packet names, one line each, newest first. */
const MAX_RESUME_WEB_FETCHES = 8

/** How many left-out files the packet lists; a longer list belongs in `token-goat compact-manifest`. */
const MAX_RESUME_DROPPED = 16

/** limit: 12 reopen files, newest read first. revisit-when: a real packet needs a file past the twelfth. */
const MAX_RESUME_REOPEN_FILES = 12
/** A redaction placeholder in a stored symbol: the save-time redactor replaced a secret, so the symbol names nothing that can be reopened. */
const SYMBOL_PLACEHOLDER_RE = /\[REDACTED:[a-z_]+\]/

/** limit: 1,200 characters of reopen specs. revisit-when: a real reopen line is cut by this length first. */
const MAX_RESUME_REOPEN_CHARS = 1_200

/** Longest a command is printed in the "Recent bash commands" list: the rest stays behind its recall command, since a long command costs context after every compaction. */
const MAX_RESUME_BASH_COMMAND_CHARS = 300

/** One list row for a recent bash command: masked first so a secret cannot be cut short of its pattern, then made one display-safe line and cut at {@link MAX_RESUME_BASH_COMMAND_CHARS} characters with a visible mark, then the command that recalls its output (left out when `id` is not a hex id, so no recall command is ever invented). */
function bashRow(command: string, id: string): string {
  const oneLine = displaySafeText(redactSecrets(command).text)
  const points = Array.from(oneLine)
  const cut = points.length > MAX_RESUME_BASH_COMMAND_CHARS
  const shown = cut ? `${points.slice(0, MAX_RESUME_BASH_COMMAND_CHARS).join('')} ... [cut at ${MAX_RESUME_BASH_COMMAND_CHARS} characters]` : oneLine
  return /^[0-9a-f]{8,64}$/i.test(id) ? `- ${shown} (recall: token-goat bash-output ${id})` : `- ${shown}`
}

/** Row suffix for a file the latest compaction summary did not mention. */
const DROPPED_MARK = ' (not in the compaction summary)'

// Mirrors the Python predecessor's `_SKILL_MAX_COUNT`/`_SKILL_MAX_CHARS_EACH` (resume.py): how many recently-loaded skills to surface, and how many characters of each one's checklist section to keep before the per-skill budget forces a truncation.
const SKILL_MAX_COUNT = 3
const SKILL_MAX_CHARS_EACH = 400

/** Build the `## Skills` section: for each of the most recently loaded skills this session (per {@link listSkills}, already sorted newest-first), extract its checklist/DoD section (via {@link extractChecklistSection}) from the skill's on-disk body -- the same source `token-goat skill-body <name>` reads. Falls back to a bare pointer line when no checklist section is found (an unstructured skill, or the source file is no longer readable) so the skill's use this session is still visible even without extractable content, mirroring the Python original's identical fallback. Ports resume.py's "Section 1: Skill checklists" -- dropped entirely in the TS port even though every primitive it needs (listSkills, getSkillFilePath, extractChecklistSection) was already implemented and unit-tested here, just never wired to this call site. Without it, `token-goat resume` silently omitted every skill a session had loaded, unlike the Python predecessor whose resume packet led with exactly this section. */
async function buildSkillsSection(sessionId: string): Promise<string[]> {
  const loaded = await listSkills(sessionId)
  // A skill refused at its first load left only a refusal record; one that was loaded since is already in `loaded`.
  const listed = new Set(loaded.map((s) => s.name))
  const refused = listRefusedSkills(sessionId).filter((r) => !listed.has(r.name)).map((r) => ({ name: r.name, sourcePath: r.sourcePath, refused: true }))
  const skills: Array<{ name: string; sourcePath?: string | null; refused?: boolean }> = [...loaded, ...refused]
  if (skills.length === 0) return []

  const skillLines: string[] = ['## Skills']
  for (const skill of skills.slice(0, SKILL_MAX_COUNT)) {
    let checklist: string | null = null
    try {
      // The path is the one recorded for the entry listSkills picked for this session: a lookup by name alone found another session's skill of the same name.
      const filePath = skill.sourcePath ?? null
      // The checklist is skill-file text, so a host-denied skill file gets the pointer-only line.
      if (filePath !== null && readDenial(filePath) === null) {
        // Redacted whole, before the checklist is cut out, so a secret split by the cut is still matched; both branches below print this text.
        const body = redactSecrets(await readFile(filePath, 'utf-8')).text
        checklist = extractChecklistSection(body)
      }
    } catch {
      // fail-soft: unreadable skill file falls through to the pointer-only line below
      checklist = null
    }
    if (checklist !== null) {
      const trimmed =
        checklist.length > SKILL_MAX_CHARS_EACH ? checklist.slice(0, SKILL_MAX_CHARS_EACH).trimEnd() + '…' : checklist
      // Both halves are repository-controlled -- a checked-in skill file names itself and writes its own DoD -- and this packet is emitted in token-goat's own voice. The name is one token, so it takes the full displaySafeText; the checklist is a multi-line block whose markdown is the point of reproducing it, so it takes the marker half only.
      skillLines.push(`**${displaySafeText(skill.name)}**:`)
      skillLines.push(injectionFencingEnabled() ? fenceFileText(trimmed) : neutralizeSpokenMarkers(trimmed))
      // The model was handed a slice or the headings of this one, not the text: say how to get it.
      if (skill.refused === true) skillLines.push(`Refused at first load; full text: \`token-goat skill-body ${quotedArg(displaySafeText(skill.name))}\``)
    } else {
      skillLines.push(`**${displaySafeText(skill.name)}** — \`token-goat skill-body ${quotedArg(displaySafeText(skill.name))}\``)
    }
  }
  skillLines.push('')
  return skillLines
}

/** Each file's newest recorded line range, by the key `fileLineRanges` stores it under: `[key, [[start, end], ...]]` pairs. */
function newestRangeByKey(raw: Record<string, unknown>): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>()
  const pairs = Array.isArray(raw['fileLineRanges']) ? (raw['fileLineRanges'] as unknown[]) : []
  for (const pair of pairs) {
    const [key, ranges] = Array.isArray(pair) ? (pair as unknown[]) : []
    if (typeof key !== 'string' || !Array.isArray(ranges)) continue
    const last: unknown = (ranges as unknown[]).at(-1)
    if (!Array.isArray(last)) continue
    const [start, end] = last as unknown[]
    if (typeof start === 'number' && typeof end === 'number') out.set(key, [start, end])
  }
  return out
}

/** The path a `token-goat read` run from the session cwd resolves to: relative to that cwd, or absolute when no relative form exists (another drive). Both sides are link-resolved first, so a file recorded through a link (`/var/...`) and a cwd given by its real path (`/private/var/...`) still relate by their short form. */
function pathFromSessionCwd(sessionCwd: string, absolute: string): string {
  const rel = relative(resolvedOrSelf(sessionCwd), resolvedOrSelf(absolute))
  return (isAbsolute(rel) ? absolute : rel).replace(/\\/g, '/')
}

/** The `token-goat read` arguments that reopen the newest files the session read and that still exist, newest first. */
async function reopenSpecs(raw: Record<string, unknown>, root: string, skip: ReadonlySet<string>, sessionCwd: string): Promise<string[]> {
  const files = Array.isArray(raw['files']) ? (raw['files'] as Array<Record<string, unknown>>) : []
  const ranges = newestRangeByKey(raw)
  const readAt = (f: Record<string, unknown>): number => (typeof f['lastReadAt'] === 'number' ? f['lastReadAt'] : 0)
  const candidates = files
    .filter((f) => f['wasEdited'] !== true && typeof f['path'] === 'string' && f['path'] !== '' && !skip.has(foldPath(f['path'])))
    .sort((a, b) => readAt(b) - readAt(a))
  const config = loadConfig()
  const pathConfig: Config = { ...config, redaction: { ...config.redaction, strict: false } }
  const values: string[] = []
  for (const f of candidates) {
    if (values.length >= MAX_RESUME_REOPEN_FILES) break
    const file = f['path'] as string
    const absolute = resolve(root, file)
    // A file that is gone, or is not a regular file, has nothing to reopen; a stat that fails for any other reason counts the same.
    if (!(await statFile(absolute).then((s) => s.isFile(), () => false))) continue
    // A file the host's Read rules deny is left out: the reopen line would name a read the host refuses.
    if (readDenial(absolute, { cwd: root, projectDir: root }) !== null) continue
    const display = pathFromSessionCwd(sessionCwd, absolute)
    const symbols = Array.isArray(f['symbols_read']) ? (f['symbols_read'] as unknown[]) : []
    const symbol: unknown = symbols.at(-1)
    // A saved placeholder, or a symbol the redactor changes, drops the entry: its reopen cannot run as printed.
    if (typeof symbol === 'string' && symbol !== '' && (SYMBOL_PLACEHOLDER_RE.test(symbol) || redactSecrets(symbol, config).text !== symbol)) continue
    // The path part gets the known-shape pass only (strict off): a random directory name is not a secret, but a secret shape in the path still drops the entry.
    if (redactSecrets(display, pathConfig).text !== display) continue
    const range = ranges.get(foldPath(normalizePath(file)))
    const value =
      typeof symbol === 'string' && symbol !== '' ? `${display}::${symbol}` : range !== undefined ? `${display}@${range[0]}-${range[1]}` : display
    // A value the shell or the display would alter cannot be reopened as printed, so that file is left out rather than printed wrong.
    if (!canQuoteArg(value) || displaySafeText(value) !== value) continue
    // The cap counts the values as the reopen line prints them, quoted.
    if (quotedArgs(...values, value).join(' ').length > MAX_RESUME_REOPEN_CHARS) break
    values.push(value)
  }
  return values
}

/** Build a recovery context packet for the given session id. Returns null if the session blob is not found. Never throws. */
export async function buildResumePacket(sessionId: string): Promise<string | null> {
  // A subagent's state key is salted, and its file is spelled by sessionFileStem, which loadBlob does not know.
  const blob = sessionId.includes(AGENT_SALT_SEPARATOR) ? readSessionStateFile(sessionId) : loadBlob(SESSIONS_SUBDIR, sessionFileStem(sessionId))
  if (blob === null || typeof blob !== 'object') return null
  const raw = blob as Record<string, unknown>
  const filesArr = Array.isArray(raw['files']) ? (raw['files'] as Array<Record<string, unknown>>) : []
  const lines: string[] = [`# Resume packet — session ${displaySafeText(sessionId)}`, '']

  try {
    lines.push(...(await buildSkillsSection(sessionId)))
  } catch {
    // fail-soft: skill lookup must never block the rest of the resume packet
  }

  // Which of the manifest's paths the latest compaction summary left out (postCompactHandler writes it; PostCompact runs before SessionStart(compact)). Compared in displaySafePath form, which is how the manifest records the paths it printed.
  const dropped = new Set(readCompactDroppedPaths(sessionId))
  const row = (p: string): string => {
    const shown = displaySafePath(p)
    return dropped.delete(shown) ? `- ${shown}${DROPPED_MARK}` : `- ${shown}`
  }

  const isAgentKey = sessionId.includes(AGENT_SALT_SEPARATOR)
  const editedStamp = (f: Record<string, unknown>): number => (typeof f['lastEditedAt'] === 'number' ? f['lastEditedAt'] : 0)
  // Newest edit first: the cap below keeps the ten most recent, not the ten stored first. The session's own key lists its subagents' edits too, as the manifest does: one scan of the sibling state files (a subagent's own packet lists only its own), each file read once.
  const siblingFiles = isAgentKey ? [] : listSiblingSessionStates(sessionId).flatMap((s) => s.files as unknown as Array<Record<string, unknown>>)
  const newestEditByPath = new Map<string, Record<string, unknown>>()
  for (const f of [...filesArr, ...siblingFiles]) {
    if (f['wasEdited'] !== true || typeof f['path'] !== 'string' || f['path'] === '') continue
    const key = foldPath(f['path'])
    const prev = newestEditByPath.get(key)
    if (prev === undefined || editedStamp(f) > editedStamp(prev)) newestEditByPath.set(key, f)
  }
  const allEdited = [...newestEditByPath.values()].sort((a, b) => editedStamp(b) - editedStamp(a))
  const editedPaths = allEdited.map((f) => f['path'] as string).slice(0, 10)
  if (editedPaths.length > 0) {
    lines.push(isAgentKey ? '## Edited files' : "## Edited files (the whole session's, newest first; may include other agents' work, and a subagent follows its own task, not this list)")
    for (const p of editedPaths) lines.push(row(p))
    lines.push('')
  }

  // The newest files the session read, reopened in one `token-goat read` call; edited files are above.
  let root: string | undefined
  let reopen: string[] = []
  try {
    root = resolveProjectRoot()
    // Every edited file is skipped, not only the ten the edited list shows; the map's keys are already folded.
    reopen = await reopenSpecs(raw, root, new Set(newestEditByPath.keys()), process.cwd())
  } catch {
    // fail-soft: the packet is still delivered; the git section resolves the root itself
  }
  if (reopen.length > 0) {
    lines.push('## Last files read')
    lines.push(`You last looked at ${reopen.length} ${reopen.length === 1 ? 'file' : 'files'}. Reopen what you need in one call: token-goat read ${quotedArgs(...reopen).join(' ')}`)
    lines.push('')
  }

  // Every file the summary dropped, reopen-line files too: the reopen line does not say which it lost.
  if (dropped.size > 0) {
    const rest = [...dropped]
    lines.push('## Also not in the compaction summary')
    for (const p of rest.slice(0, MAX_RESUME_DROPPED)) lines.push(`- ${p}`)
    if (rest.length > MAX_RESUME_DROPPED) lines.push(`- ... and ${rest.length - MAX_RESUME_DROPPED} more`)
    lines.push('')
  }

  const bashOutputs = Array.isArray(raw['bashOutputs']) ? (raw['bashOutputs'] as Array<unknown>) : []
  const recentBash = bashOutputs.slice(-2)
  const bashRows: string[] = []
  for (const entry of recentBash) {
    if (Array.isArray(entry) && typeof entry[1] === 'string') {
      const bashEntry = getBashOutput(entry[1])
      // A multi-line command (heredoc, multi-line script) embeds literal newlines into bashEntry.command; pushed raw, each line becomes its own top-level markdown line with only the first prefixed `- `, breaking this list's structure for the model reading it. Collapse to one line, same defect class as mcp_compress.ts's cellText. displaySafeText replaces the old tab/newline squeeze rather than stacking with it: it already escapes C0 controls, and the two together would double-process the same bytes.
      if (bashEntry !== null) bashRows.push(bashRow(bashEntry.command, entry[1]))
    }
  }
  if (bashRows.length > 0) lines.push('## Recent bash commands', ...bashRows, '')

  // A fetched page is the one kind of session state that cannot be recovered by re-reading the working tree: the URL is gone from the model's context and nothing on disk names it. The blob stores `[key, cacheId]` pairs in the same composite-key shape the compaction manifest renders, so this shares that renderer rather than re-deriving the split -- taking the most recent fetches, since a resume is a recency question. The whole section is dropped on a malformed entry rather than printing a half-row: the cacheId is what makes the row actionable via `web-output`.
  const webFetches = Array.isArray(raw['webFetches']) ? (raw['webFetches'] as Array<unknown>) : []
  // Pages fetched before a compaction come first (oldest), so the newest still lead after the reverse below and the cap drops the oldest.
  const earlierWebFetches = Array.isArray(raw['earlierWebFetches']) ? (raw['earlierWebFetches'] as Array<unknown>) : []
  const currentWebKeys = new Set(webFetches.map((e) => (Array.isArray(e) ? e[0] : undefined)))
  const webEntries = [...earlierWebFetches.filter((e) => !(Array.isArray(e) && currentWebKeys.has(e[0]))), ...webFetches]
    .slice(-MAX_RESUME_WEB_FETCHES)
    .reverse()
    .filter((e): e is [string, string] => Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'string')
  const webRows = renderWebFetchRows(webEntries)
  if (webRows.length > 0) {
    lines.push('## Web pages fetched')
    lines.push(...webRows)
    lines.push('')
  }

  try {
    const projectRoot = root ?? resolveProjectRoot()
    // `diff --stat` lists a tracked file whose index timestamp is stale even when its content matches, so `status` (which compares content) names the changed paths first and the diffstat is limited to them.
    const status = await runGitAsyncLazy(['status', '--porcelain=v1', '-z', '--untracked-files=no'], { cwd: projectRoot, timeoutMs: RESUME_GIT_TIMEOUT_MS })
    const changed = changedPathsOfStatusZ(status.stdout)
    // Status names paths from the top of the repository, so the pathspec reads them from the top too (the project root can be a folder inside it). Paths together past the limit make a command line Windows refuses, so the plain diffstat answers then.
    const pathspecs = changed.map((p) => `:(top,literal)${p}`)
    const fits = pathspecs.reduce((n, a) => n + a.length + 1, 0) <= RESUME_DIFF_ARGS_MAX_CHARS
    const git = { cwd: projectRoot, timeoutMs: RESUME_GIT_TIMEOUT_MS }
    const scope = fits ? ['--', ...pathspecs] : []
    let runs: Array<Awaited<ReturnType<typeof runGitAsyncLazy>>> = []
    if (status.exitCode === 0 && !status.unfinished && changed.length > 0) {
      // Against HEAD, so a staged change shows as the manifest counts it; before the first commit there is no HEAD, and the index is what a staged file differs from, then the work tree from the index. Exit 1 of the quiet probe means "no such commit"; any other answer is not an answer.
      const head = await runGitAsyncLazy(['rev-parse', '--verify', '--quiet', 'HEAD'], git)
      if (head.unfinished || (head.exitCode !== 0 && head.exitCode !== 1)) runs = [head]
      else if (head.exitCode === 0) runs = [await runGitAsyncLazy(['diff', '--stat', 'HEAD', ...scope], git)]
      else runs = [await runGitAsyncLazy(['diff', '--cached', '--stat', ...scope], git), await runGitAsyncLazy(['diff', '--stat', ...scope], git)]
    }
    const stat = runs.filter((r) => r.exitCode === 0 && !r.unfinished).map((r) => r.stdout.trim()).filter((s) => s.length > 0).join('\n')
    // A diff git did not finish (killed, or never started), or answered with an error, is unknown, not clean: leaving the section out would tell the next session the tree has no uncommitted changes.
    const unknown = status.unfinished || runs.some((r) => r.unfinished || r.exitCode !== 0)
    if (stat.length > 0 || unknown) {
      lines.push('## Uncommitted changes (git diff --stat)')
      // Per line rather than over the block: the diffstat's own newlines are its structure, and displaySafeText escapes a newline. The filenames in it are the repository's, so the block carries the same marker risk every other row here does.
      if (stat.length > 0) lines.push(stat.split('\n').map(displaySafeText).join('\n'))
      if (unknown) lines.push('git did not finish, so whether the tree has uncommitted changes is unknown')
      lines.push('')
    }
  } catch {
    // fail-soft: git not available or not a repo
  }

  const text = lines.join('\n')
  if (text.length <= MAX_RESUME_CHARS) return text
  return closeCutFence(safeSlice(text, MAX_RESUME_CHARS)) + '\n... (truncated to cap)\n'
}
