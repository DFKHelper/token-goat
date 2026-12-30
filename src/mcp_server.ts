/** MCP (Model Context Protocol) stdio server exposing token-goat's surgical-read commands as tools, so any MCP-aware harness (VS Code, Copilot CLI, etc.) can call them in-process instead of shelling out to `token-goat <cmd>`. Every tool handler mirroring a CLI command is a thin adapter over the same `run*`/`runSemantic` functions the CLI commands in `cli.ts` call — no logic is duplicated, so a fix or format change to a surgical-read command applies to both surfaces automatically. The one exception is `index_status`, which has no CLI counterpart by design: it answers a question only an MCP client needs to ask (is an empty result "no match" or "index not ready?"), since CLI users have the hook layer and `doctor`/`stats` for the same signal. */

import { AsyncLocalStorage } from 'async_hooks'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// Type-only, so both are erased at compile time and neither reaches the bundle's import list. The runtime value is loaded inside createMcpServer -- see the note on that function.
import type { CallToolResult, McpServer } from './mcp_jsonrpc.js'

import { buildProjectMap, formatProjectMap, mapLookupBytesSaved } from './baseline.js'
import { assertWalkableRoot } from './walk_index.js'
import { claudeConfigDir } from './claude_config_dir.js'
import { ENV_KEYS, VERSION, dataDir, globalDbPath } from './constants.js'
import { envStrList } from './env.js'
import { rememberStartedBuild } from './own_chunk_missing.js'
import { runRead, runGrep, ABSENT_PIN, ConfinementIdentityError, fileIdentity, pinKey, withPinnedReads } from './read_commands.js'
import { runSymbol } from './read_symbol.js'
import { runSection } from './read_section.js'
import { runSkeleton, runOutline } from './read_outline.js'
import { runSemantic } from './read_semantic.js'
import { runBrief } from './read_brief.js'
import { runChanged } from './read_git.js'
import { runImports, runExports } from './read_inspect.js'
import { resolveProjectConfinement, specFilePart } from './read_spec.js'
import { runRefs } from './read_refs.js'
import { copilotCliUserRoot } from './copilot_home.js'
import { recordStat, savedTokensFromBytes } from './stats.js'
import {
  compressText,
  type CompressionResult,
  createHandoff,
  describeContentNamedByHandoff,
  describeMissingHandoff,
  describeUnreadableContent,
  isContentExpired,
  namedContentNotes,
  olderCopyNote,
  resolveHandoffDetailed,
  retrieveText,
  unreadableRecordNote,
  CONTENT_MAX_INPUT_CHARS,
} from './content_store.js'
import { resolveProjectRoot } from './project.js'
import { getProjectIndexCounts, getEmbeddingCoverage, indexCoverageLine, isIndexEmptyForProject } from './index_health.js'
import { pendingDirtyPathKeys } from './dirty_queue.js'
import { requestReconcileSafe } from './hooks_index.js'
import { isWorkerRunning } from './worker_lifecycle.js'
import { chunkVectorsTableExists } from './chunk_vectors.js'
import { getDb } from './db.js'
import { embeddingsDepsAvailable } from './embeddings.js'
import { checkSemanticReadiness } from './embed_preflight.js'
import { loadConfig } from './config.js'
import { pathSuffixClause } from './sql_path.js'
import { extractErrorMessage, foldCaseForContainment } from './util.js'
import { statThroughHandle } from './handle_stat.js'
import { normalizePath, displaySafeJson, displaySafeText } from './paths.js'
import { disableProjectRootFallback, expandSpecPath } from './spec_path.js'
import { expandGlobs } from './cli_diagnostics.js'
import { displaySafeFailureText } from './command_error.js'
import { echoedValue, stripUnsafeSuggestions } from './hint_suggestion_guard.js'
import { forClient, mcpFriendlyText, mcpToolListed } from './mcp_client_text.js'

// Upper bounds for the MCP tools' numeric params, matching the `.max(CONTENT_MAX_INPUT_CHARS)` convention `compress_text` already uses. The `run*` handlers apply no upper clamp of their own (`limit`/`top` go straight into a SQL LIMIT, `maxLines` into a `.slice`), so an unbounded value there is mostly a no-op cap rather than an allocation; `context` is the one that genuinely amplifies, since every extra line is emitted per match.
const MCP_MAX_LIMIT = 1000
const MCP_MAX_CONTEXT_LINES = 50
const MCP_MAX_OUTPUT_LINES = 10_000
// minLines only filters, so its bound need only exceed any real symbol's length; left unbounded, an integer field advertises plus and minus 2^53 in its schema.
const MCP_MAX_MIN_LINES = 100_000

/** The tools `tools/list` advertises when `TOKEN_GOAT_MCP_TOOLS` is unset: the core lookups, because every advertised tool costs its schema on each request of the session (13,029 bytes for all eighteen at 2.9.30, about 5.5 KB for these seven). `retrieve_text` is in it because text and the VS Code decoder server send the model there to recover a compressed payload. The rest are opt-in by naming them in `TOKEN_GOAT_MCP_TOOLS`, and no text token-goat sends over MCP may name one of them as a tool to call unless the effective list holds it. */
export const DEFAULT_MCP_TOOLS: readonly string[] = ['symbol', 'read', 'section', 'outline', 'semantic', 'refs', 'retrieve_text']

/** What one tool call says to the model besides its answer. With `json: true` these ride in a second text block so the first stays the JSON document alone; without it they follow the answer text. Kept per call (an async-local store) so two calls in flight never mix their notes. */
type CallNotes = { json: boolean; notes: string[] }
const callNotes = new AsyncLocalStorage<CallNotes>()

/** Says `note` to the model through the current call's result, or on stderr when no tool call is running. */
function noteForModel(note: string): void {
  const call = callNotes.getStore()
  if (call === undefined) process.stderr.write(note.endsWith('\n') ? note : `${note}\n`)
  else call.notes.push(note)
}

/** Wraps a `{ text, code }` result from a read_commands handler into an MCP `CallToolResult`. A failure is token-goat's own words around names taken from the index, so it gets what the CLI's stderr and every hook's output get: each line display-safe (formatFailedResultText's escaping) and any suggested command whose quoting a name broke out of dropped (the relay's guard), and then its CLI retry commands and `--flag` switches worded as tool-call guidance. A success is left as its handler built it, because it carries a file's own content, which none of the three may rewrite: a note token-goat appends to a success is worded for MCP where it is built (mcp_client_text.ts forClient). */
function toCallToolResult(result: { text: string; code: number }): CallToolResult {
  const text = result.code === 0 ? result.text : mcpFriendlyText(stripUnsafeSuggestions(displaySafeFailureText(result.text)))
  return {
    content: [{ type: 'text', text }],
    isError: result.code !== 0,
  }
}

// VS Code Chat has no hook layer, so this tool is its entire compression surface: return the base64url payload only when inlining it is genuinely cheaper in tokens than the original text, otherwise the "compression" tool would inflate the very context it claims to shrink.
function compressionPayload(result: CompressionResult): Record<string, unknown> {
  if (result.inlineWins) return { ...result }
  const { compact: _compact, ...rest } = result
  return { ...rest, payloadWithheld: 'inlining the compact payload would cost more tokens than the original text; use the recovery command to retrieve it' }
}

function toRawCallToolResult(result: { text: string; code: number }): CallToolResult {
  return {
    content: [{ type: 'text', text: result.text }],
    isError: result.code !== 0,
  }
}

/** True when `text` is one JSON document that parses on its own. */
function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** Captures everything written to `process.stdout`/`process.stderr` during `fn()`, in call order, restoring the original write functions before returning (even if `fn` throws). `runRefs`/`runChanged`/`runGrep`/`runImports`/`runExports` -- unlike the `{ text, code }`- returning handlers `toCallToolResult` adapts above -- print their own output via `emit()`/`emitErr()` (raw `process.stdout`/`process.stderr` writes) and return only an exit code, matching what their CLI callers (`runExit` in cli.ts) expect. An MCP stdio server speaks JSON-RPC over that SAME stdout stream, so letting one of them write raw text straight to the real `process.stdout` here would corrupt every in-flight MCP message, not just this tool's response -- this capture is what stands in for that missing return value, without touching read_commands.ts's printing behavior (which the CLI still depends on byte-for-byte). */
function captureOutput(fn: () => number): { code: number; text: string } {
  const chunks: string[] = []
  const outChunks: string[] = []
  const errChunks: string[] = []
  // stdout carries the result, which may be a file's own lines; stderr carries only token-goat's notes, so those alone are worded for the MCP client. Both go into one ordered text, which is the answer unless `json: true` splits them once the exit code is known.
  const recorder = (word: (text: string) => string, own: string[]) => (chunk: unknown, encodingOrCb?: unknown, maybeCb?: unknown): boolean => {
    const text = word(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf-8'))
    chunks.push(text)
    own.push(text)
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : typeof maybeCb === 'function' ? maybeCb : undefined
    if (typeof callback === 'function') callback()
    return true
  }
  const origStdoutWrite = process.stdout.write.bind(process.stdout)
  const origStderrWrite = process.stderr.write.bind(process.stderr)
  process.stdout.write = recorder((text) => text, outChunks) as typeof process.stdout.write
  process.stderr.write = recorder(forClient, errChunks) as typeof process.stderr.write
  try {
    const code = fn()
    const call = callNotes.getStore()
    // With `json: true` the stderr notes leave the text and ride in the call's second block, so the document is never searched out of mixed text. That holds for a success, and for a failure that printed a document; a failure with none keeps its message in the first block, in call order, so toCallToolResult makes it safe.
    if (call?.json === true && errChunks.length > 0) {
      if (code === 0) {
        call.notes.push(...errChunks)
        return { code, text: outChunks.join('') }
      }
      const document = outChunks.join('')
      if (parsesAsJson(document)) {
        call.notes.push(mcpFriendlyText(stripUnsafeSuggestions(displaySafeFailureText(errChunks.join('')))))
        return { code, text: document }
      }
    }
    return { code, text: chunks.join('') }
  } finally {
    process.stdout.write = origStdoutWrite
    process.stderr.write = origStderrWrite
  }
}

/** Adapts a `run*` handler that prints its own output and returns only an exit code (see {@link captureOutput}) into the same `CallToolResult` shape {@link toCallToolResult} produces for the `{ text, code }`-returning handlers. */
function toCallToolResultFromExitCode(fn: () => number): CallToolResult {
  const { code, text } = captureOutput(fn)
  return toCallToolResult({ text, code })
}

/** Filesystem admission gate for the MCP read tools. The CLI is deliberately unconfined -- `token-goat read /etc/passwd` is a legitimate thing for a human at a shell to do -- but the MCP tools are thin adapters over the same `run*` functions, so without this an MCP client inherits unrestricted filesystem read through them. Enforced here, in the MCP layer only; `read_commands.ts` is shared with the CLI and is left alone. Defense in depth, not a closed hole: a caller that can reach these tools can usually also call its harness's own read tool. This narrows one specific sink, it does not sandbox the agent. */
/** The real path of `p`, or `null` when this process could not determine it. ABSENT and UNREADABLE are different answers, and collapsing them into "return the caller's own spelling" was a fail-OPEN branch on a confinement boundary: a target whose real location could not be seen was then compared LEXICALLY, so a path that merely looks like it is under the root was admitted and opened. That is the identical defect {@link isInsideRoot} documents as removed from `path_containment.ts`; this second boundary never adopted the fix, and the two failed in opposite directions. ENOENT and ENOTDIR keep the lexical answer deliberately. A spec may name a file that does not exist, and that read must fail as an ordinary "could not read" rather than as a confinement refusal; the `ABSENT_PIN` that `confineTargets` writes for exactly this case is what keeps it honest if something is created at the path between validation and the read. Every other errno -- EACCES or EPERM on an untraversable ancestor, ELOOP on a symlink cycle, EIO -- means the answer is unknown, and unknown is not "inside". This deliberately does NOT rest on any claim that some path resolves for `open` but not for `realpathSync.native`. That divergence was asserted here for Windows reparse points and does not reproduce: measured 2026-09-13 on Windows 11 / Node 24 against three AppExecLink aliases under `%LOCALAPPDATA%\Microsoft\WindowsApps`, the likeliest candidate shape, `realpathSync.native`, `realpathSync` and `openSync` all answer EACCES alike. The rule holds without it: an errno this process cannot interpret is an answer it does not have, and a gate that guesses on one is the fail-open branch this function exists to remove. */
function realPathForContainment(p: string): string | null {
  try {
    return fs.realpathSync.native(p)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? absentPathForContainment(p) : null
  }
}

/** Steps up from an absent path before the caller's spelling is kept: far deeper than any real project, and it bounds the lookups a long made-up path can cost. */
const MAX_ABSENT_ANCESTORS = 64

/** Where an absent `p` would be: the real path of its nearest existing folder with the missing rest appended. The root it is compared with is a real path, so the caller's own spelling judged an absent name under a root reached through a link (or an 8.3 short name) to be outside it, and judged an absent name behind an in-root link to an outside folder to be inside. `null` when a folder on the way cannot be resolved, for the reason {@link realPathForContainment} gives. */
function absentPathForContainment(p: string): string | null {
  let dir = path.dirname(p)
  for (let step = 0; step < MAX_ABSENT_ANCESTORS; step++) {
    try {
      return path.join(fs.realpathSync.native(dir), path.relative(dir, p))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null
    }
    const up = path.dirname(dir)
    if (up === dir) return p
    dir = up
  }
  return p
}

/** Case-folded on Windows, where the same directory has many valid spellings and a case-sensitive compare would reject legitimate in-root reads. ASCII only -- `toLowerCase()` folds pairs NTFS keeps apart, and that admits a real outside directory as the root; see {@link foldCaseForContainment}. */
function forCompare(p: string): string {
  return process.platform === 'win32' ? foldCaseForContainment(p) : p
}

/** The server's own project root, or the working directory when no root resolves; the base an inferred root is compared against. */
function ownRoot(): string {
  try {
    return resolveProjectRoot({})
  } catch {
    return process.cwd()
  }
}

// A server started in the home folder, in a folder that contains it, or at a filesystem root has no project of its own: the same folders `index` refuses to walk (walk_index.ts::assertWalkableRoot), so the two never disagree about what counts as one project.
function ownProjectRoot(): string | null {
  const root = ownRoot()
  try {
    assertWalkableRoot(root)
    return root
  } catch {
    return null
  }
}

/** Thrown when a call names a file that two or more indexed projects hold and the server has no project of its own to prefer: the answer would come from a project the caller did not choose, so none is picked. */
export class AmbiguousProjectError extends Error {}

// Ambiguity is judged among the projects the caller may read; one outside allowed_roots is never counted or named.
function rootIsAllowed(root: string): boolean {
  try {
    assertRootAllowed(root)
    return true
  } catch {
    return false
  }
}

// The project of the first indexed row whose file exists. A server with a project of its own leaves the answer to it when one row lies under it; a server without one refuses when the existing rows belong to more than one project.
function inferRootFromRows(filePaths: readonly string[], target: string): { ownWins: boolean; root: string | null } {
  const own = ownProjectRoot()
  if (own !== null && filePaths.some((p) => isUnderRoot(p, own))) return { ownWins: true, root: null }
  const roots: string[] = []
  for (const p of filePaths) {
    if (!fs.existsSync(p)) continue
    const root = resolveProjectRoot({ project: path.dirname(p) })
    if (!rootIsAllowed(root)) continue
    if (!roots.some((r) => forCompare(normalizePath(r)) === forCompare(normalizePath(root)))) roots.push(root)
  }
  if (roots.length === 0) return { ownWins: false, root: null }
  if (own === null && roots.length > 1) {
    throw new AmbiguousProjectError(`${echoedValue(target)} is in more than one indexed project (${roots.map((r) => normalizePath(r)).join(', ')}) and this server has no project of its own, so none was picked. Pass projectRoot: "<workspace-path>" to choose one.`)
  }
  return { ownWins: false, root: roots[0]! }
}

function isUnderRoot(filePath: string, root: string): boolean {
  const prefix = normalizePath(root).toLowerCase().replace(/\/+$/, '') + '/'
  return normalizePath(filePath).toLowerCase().startsWith(prefix)
}

/** An `ORDER BY` term and its binds that put rows under the server's own project first (the same prefix test as `isUnderRoot`, by length so `_` and `%` stay literal); empty when the server has no project of its own. */
function ownPrefixBinds(): { order: (column: string) => string; binds: (string | number)[] } {
  const own = ownProjectRoot()
  if (own === null) return { order: () => '', binds: [] }
  const prefix = normalizePath(own).toLowerCase().replace(/\/+$/, '') + '/'
  return { order: (column) => `TG_LOWER(substr(${column}, 1, ?)) = ? DESC, `, binds: [prefix.length, prefix] }
}

/** The one line that says which project an inferred answer came from, so a caller who named no projectRoot can see the answer is not from the server's own project. */
export function inferredRootNote(target: string, root: string): string {
  return `token-goat: ${echoedValue(target)} was not found in this server's project, so the answer comes from the project at ${displaySafeText(normalizePath(root))}\n`
}

export function inferProjectRootFromTarget(target: string): string | null {
  const file = specFilePart(target)
  if (!file) return null

  // 1. If file is absolute and exists on disk, resolve its project root
  if (path.isAbsolute(file)) {
    if (fs.existsSync(file)) {
      try {
        return resolveProjectRoot({ project: path.dirname(file) })
      } catch {
        return null
      }
    }
    return null
  }

  // 2. If relative file exists in server process.cwd(), let default cwd handle it
  try {
    if (fs.existsSync(path.resolve(process.cwd(), file))) {
      return null
    }
  } catch {
    // ignore
  }

  // 3. Search indexed files in global.db for matching suffix
  const dbPath = globalDbPath()
  if (fs.existsSync(dbPath)) {
    let paths: string[] = []
    try {
      const db = getDb(dbPath)
      // Suffix equality (not LIKE) so `_` and `%` in a file name stay literal; shortest path first keeps the pick deterministic.
      const suffix = pathSuffixClause('path')
      // The server's own project is ranked first, so the cut at 5 rows never drops its row in favour of other projects' shorter paths.
      const own = ownPrefixBinds()
      const rows = db
        .prepare(`SELECT path FROM files WHERE ${suffix.clause} ORDER BY ${own.order('path')}length(path), path LIMIT 5`)
        .all(...suffix.params(normalizePath(file)), ...own.binds) as { path: string }[]
      paths = rows.map((row) => row.path)
    } catch {
      // If DB is locked or query fails, skip silently
    }
    const inferred = inferRootFromRows(paths, target)
    if (inferred.ownWins || inferred.root !== null) return inferred.root
  }

  // 4. If target is a bare symbol name (no path, no separator), check symbols table
  if (!file.includes('/') && !file.includes('\\') && !file.includes('.')) {
    if (fs.existsSync(dbPath)) {
      let paths: string[] = []
      try {
        const db = getDb(dbPath)
        const own = ownPrefixBinds()
        const rows = db.prepare(`SELECT file_path FROM symbols WHERE name = ? ORDER BY ${own.order('file_path')}file_path LIMIT 50`).all(file, ...own.binds) as { file_path: string }[]
        paths = rows.map((row) => row.file_path)
      } catch {
        // skip
      }
      return inferRootFromRows(paths, target).root
    }
  }

  return null
}

/** Whether the index holds at least one file under `root`. An inferred root is accepted only when this is true: inference runs when the caller named no projectRoot, and `assertRootAllowed` admits every root while `mcp.allowed_roots` is empty, so accepting the directory of any existing absolute path made that path its own root and voided confinement for every tool. Requiring an indexed project limits inference to workspaces the user already pointed token-goat at. Prefix compare by length rather than LIKE, so a `_` or `%` in the root cannot widen the match, and fail closed when the index cannot be read. */
function rootHasIndexedFiles(root: string): boolean {
  const dbPath = globalDbPath()
  if (!fs.existsSync(dbPath)) return false
  try {
    const prefix = normalizePath(root).toLowerCase().replace(/\/+$/, '') + '/'
    const row = getDb(dbPath).prepare(`SELECT 1 FROM files WHERE TG_LOWER(substr(path, 1, ?)) = ? LIMIT 1`).get(prefix.length, prefix)
    return row !== undefined
  } catch {
    return false
  }
}

const REFRESH_REQUEST_INTERVAL_MS = 10 * 60 * 1000
const refreshRequestedAt = new Map<string, number>()

// An editor that starts only this server runs no hook, so nothing else tells the worker the project changed after install. One request per root in ten minutes, recorded only when it was written, and never awaited: the answer is not slower for it.
function askForRefreshOnce(root: string): void {
  try {
    assertWalkableRoot(root)
  } catch {
    return
  }
  const key = forCompare(normalizePath(root))
  const last = refreshRequestedAt.get(key)
  const now = Date.now()
  if (last !== undefined && now - last < REFRESH_REQUEST_INTERVAL_MS) return
  try {
    if (requestReconcileSafe(root)) refreshRequestedAt.set(key, now)
  } catch {
    // A refresh request is a courtesy to the index; the call it rides on still answers.
  }
}

/** CONFINEMENT INVARIANT: the base the gate resolves a relative target against MUST be the exact base the execution layer resolves it against. Every tool handler resolves the root exactly ONCE, here, and then uses that single absolute value for BOTH the {@link confineTargets} check and the `projectRoot` option handed to the `run*` handler. Resolving a second time inside the gate (as this file used to) let the two bases diverge: the gate validated `<projectRoot>/x` while the read resolved `<server cwd>/x`, so confinement was only sound when the server process's cwd happened to equal the project root. `resolveProjectRoot` also walks up to the git toplevel, so even an explicitly supplied `projectRoot` pointing at a subdirectory of a repo resolves to a different base than the raw value -- one resolution site is the only way to guarantee the two agree. */
function resolveToolRoot(projectRoot: string | undefined, candidateTargets?: readonly string[]): string {
  if (projectRoot !== undefined) {
    const resolved = resolveProjectRoot({ project: projectRoot })
    assertRootAllowed(resolved)
    askForRefreshOnce(resolved)
    return resolved
  }

  if (candidateTargets && candidateTargets.length > 0) {
    for (const target of candidateTargets) {
      if (!target) continue
      const inferred = inferProjectRootFromTarget(target)
      if (inferred && rootHasIndexedFiles(inferred)) {
        try {
          assertRootAllowed(inferred)
          noteForModel(inferredRootNote(target, inferred))
          askForRefreshOnce(inferred)
          return inferred
        } catch {
          // If inferred root is not in allowed_roots, skip it
        }
      }
    }
  }

  const resolved = resolveProjectRoot({})
  assertRootAllowed(resolved)
  askForRefreshOnce(resolved)
  return resolved
}

// retrieve_text takes no root, so it looks under the one handoff_create and handoff_resolve default to (git top level first), not the bare cwd; a root outside mcp.allowed_roots names no handoff, and the miss keeps its plain message instead of a refusal.
function describeContentNamedInToolRoot(id: string): string | null {
  try {
    return describeContentNamedByHandoff(id, resolveToolRoot(undefined))
  } catch (error) {
    if (error instanceof RootNotAllowedError) return null
    throw error
  }
}

/** Thrown when a caller-supplied `projectRoot` resolves outside every entry in `mcp.allowed_roots`. The MCP SDK turns a handler throw into an error result for the caller, so the refusal still reaches whoever asked, and every tool gets it without each one remembering to ask. */
class RootNotAllowedError extends Error {}

/** Refuse a resolved root that the operator has not allowed. This check used to live inside {@link confineTargets}, which meant two things it should not have. Four tools -- `semantic`, `index_status`, `map` and `changed` -- resolve a caller-supplied root but read no individual file path, so they never call that function and were never checked at all: naming any directory on the machine returned its file inventory, headline symbols, indexed content chunks, or changed symbols and diff hunks, straight past the allowlist. And `confineTargets` returns early when `confine_reads_to_project_root` is off, so turning off the traversal guard silently voided the root allowlist for the other thirteen tools too, even though they are separate operator policies answering separate questions. Sitting on the one function that resolves a caller's root instead means a tool is covered by construction rather than by remembering, and the allowlist holds whatever the traversal guard is set to. Deliberately loadConfig() with NO argument -- the server's own config, never the caller-chosen root's -- which is the exact INVERSE of what mcp_server_confine_reads_config_scoping.test.ts pins for `confine_reads_to_project_root`. That is intentional: `confine_reads_to_project_root` is a workspace's policy about ITSELF, so it must be read from that workspace, while `allowed_roots` is the operator's policy about WHICH workspaces may be named at all, so reading it from the resolved root would let the root being restricted supply the setting that restricts it -- a repo could ship a project config listing itself and the allowlist would authorise the very root it exists to reject. */
/** Fixed user folders (skills, projects, sessions, editor storage) allowed without an allowlist entry. */
function getStandardAuxiliaryRoots(): string[] {
  // Only named children of the config home: CLAUDE_CONFIG_DIR=C:/ must grant C:/skills, not the drive.
  const home = os.homedir()
  const claudeHome = claudeConfigDir(home)
  const roots: string[] = [
    path.join(claudeHome, 'skills'),
    path.join(copilotCliUserRoot(home), 'skills'),
    path.join(claudeHome, 'projects'),
    path.join(copilotCliUserRoot(home), 'session-state'),
  ]
  const appData = process.env['APPDATA'] || path.join(home, 'AppData', 'Roaming')
  roots.push(
    path.join(appData, 'Code', 'User', 'workspaceStorage'),
    path.join(appData, 'Code - Insiders', 'User', 'workspaceStorage'),
    path.join(appData, 'Cursor', 'User', 'workspaceStorage'),
    path.join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage'),
    path.join(home, 'Library', 'Application Support', 'Code - Insiders', 'User', 'workspaceStorage'),
    path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'workspaceStorage'),
    path.join(home, '.config', 'Code', 'User', 'workspaceStorage'),
    path.join(home, '.config', 'Code - Insiders', 'User', 'workspaceStorage'),
    path.join(home, '.config', 'Cursor', 'User', 'workspaceStorage'),
  )
  return roots
}

/** Editor extension folder beside the running executable, by real path; empty when the folder is absent. */
function editorAssetRoots(): string[] {
  const folder = path.join(path.dirname(process.execPath), 'resources', 'app', 'extensions')
  try {
    if (!fs.statSync(folder).isDirectory()) return []
  } catch {
    return []
  }
  const real = realPathForContainment(folder)
  return real === null ? [] : [real]
}

function assertRootAllowed(resolvedRoot: string): void {
  const allowedRoots = loadConfig().mcp.allowed_roots
  if (allowedRoots.length === 0) return
  if (allowedRoots.some((allowed) => checkWithinProjectRoot(resolvedRoot, allowed).inside)) return
  if (getStandardAuxiliaryRoots().some((aux) => checkWithinProjectRoot(resolvedRoot, aux).inside)) return
  throw new RootNotAllowedError(
    `refused: ${echoedValue(resolvedRoot)} is not inside any root listed in mcp.allowed_roots. ` +
      'A caller-supplied projectRoot is untrusted input, so this deployment pins which roots may be named; ' +
      'add the root to mcp.allowed_roots (or TOKEN_GOAT_MCP_ALLOWED_ROOTS) to permit it.',
  )
}

/** Decides whether `target` resolves inside `resolvedRoot`, which must already be the absolute root produced by {@link resolveToolRoot} -- see the invariant documented there. Both sides go through `fs.realpathSync` first: a path that normalises inside the root but resolves through a symlink to somewhere outside it is the classic bypass, so the REAL path is compared against the REAL root, not the nominal one. Returns the resolved and real paths and the target's identity alongside the verdict, because a boolean is not enough to make the decision stick: resolving a path proves nothing about the object the read will later open, so the caller pins that object's identity. ORDER MATTERS. The identity stat is taken BEFORE the realpath the verdict is computed from, and that is not an accident. Stat last and a swap landing between the two calls would be validated in its pre-swap state but pinned in its post-swap state -- the pin would then certify the attacker's object as the one that passed the check, which is worse than no pin at all. Stat first and every ordering is safe: a swap before the stat is seen by the verdict and refused as out-of-root, a swap after it is caught by the identity comparison at open time. */
/** Why a containment check came out the way it did. `outside` is the ordinary refusal; the two `unresolvable-*` cases are also refusals, but they name a broken path rather than a traversal attempt, which is the difference between "fix your workspace" and "this tool is confined". */
type ContainmentReason = 'inside' | 'outside' | 'unresolvable-root' | 'unresolvable-target'

/** The outcome of one containment check. `pins` is the complete set of `pinKey -> identity` entries the caller must install, built HERE rather than by the caller. It has to be: which spellings of the target were validated is a fact only this function knows, and a caller that reconstructs the list from a couple of returned strings will miss one the moment this function starts validating another. It did. See the pin-coverage note at the end of the function. */
type ContainmentCheck = { readonly inside: boolean; readonly reason: ContainmentReason; readonly pins: readonly (readonly [string, string])[] }

/** No pins to install: every refusal path returns this, since nothing was admitted to pin. */
const NO_CHECK_PINS: readonly (readonly [string, string])[] = []

/** The `dev:ino` identity of `p` as an open handle reports it, or null when it cannot be determined -- absent, or on an unreadable parent. Through a handle and not a path `stat`, because the read side compares this against an `fstat` and on Windows a path `stat` can disagree with `fstat` about the same file (see {@link statThroughHandle}); a pin taken by path then refused every confined read as "changed identity". A target that exists but cannot be opened (a sharing lock, a file without read permission) falls back to the path `stat`: the read will fail to open it as well, so what matters there is only that the pin records something present rather than `ABSENT_PIN`. */
function identityOf(p: string): string | null {
  try {
    return fileIdentity(statThroughHandle(p))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
  }
  try {
    return fileIdentity(fs.statSync(p, { bigint: true }))
  } catch {
    return null
  }
}

/** Both map keys a validated spelling needs: the pre-realpath path and its realpath, since which one reaches the read helper depends on the handler. */
function pinsFor(abs: string, real: string, identity: string | null): readonly (readonly [string, string])[] {
  // ALWAYS pin, even when identity is null (the target couldn't be stat'd, i.e. it's absent): recording ABSENT_PIN is what stops "no map entry for this path" from meaning both "confinement is off" and "confined but unpinnable" -- without it, an in-root path validated as absent falls through to an unverified raw read the moment something is created there between validation and the read (see read_commands.ts's ABSENT_PIN and verifyStillAbsent).
  const pinIdentity = identity ?? ABSENT_PIN
  return [
    [pinKey(abs), pinIdentity],
    [pinKey(real), pinIdentity],
  ]
}

/** Exported for `tests/mcp_server_pins_the_spelling_the_reader_opens.test.ts`, which asserts the pin-coverage invariant this function is solely responsible for. It is the production entry point `confineTargets` calls, not a parallel copy: a test against a re-implementation would agree with the bug it is meant to catch, which is how the missing raw pin survived a green suite. */
export function checkWithinProjectRoot(target: string, resolvedRoot: string, readerBase: string = resolvedRoot): ContainmentCheck {
  // `readerBase` is the directory the READ layer resolves a relative target against (the project root the call named); `resolvedRoot` is only the root this check CONTAINS the target in. They differ in the allowed and auxiliary retries: resolving `sl.txt` under the alternate root measured an absent path, which compares lexically inside, so an in-root symlink to an outside file was admitted and then read.
  const rootReal = realPathForContainment(resolvedRoot)
  // Relative targets resolve against the project root, not the server process's cwd -- that is what the read_commands handlers themselves do with the same projectRoot this gate was handed, so resolving against cwd here would reject a legitimate relative spec whose read would have succeeded. Expanded first, exactly as resolveAgainstProjectRoot expands it for the read: `~/x` is the home directory to the reader, so measuring it as a directory named `~` under the root would admit a file the read then opens outside it.
  const spelled = expandSpecPath(target)
  const abs = path.resolve(readerBase, normalizePath(spelled))
  // The caller's spelling, resolved without normalisation. This is what the handler forwards and therefore what the read layer opens, so it is BOTH the second containment check below and the path whose identity is worth recording.
  const absRaw = path.resolve(readerBase, spelled)
  // Exactly ONE stat, and it is of the raw spelling. The stat is an open plus fstat, not a path stat, so that it answers the same question as the fstat the read compares it against (see identityOf). One, because the count is load-bearing: every additional stat between this point and the read is another window an attacker can swap the target in, and the ordering argument above only holds for a stat that precedes the realpath calls. A second stat added here for the normalized spelling reopened precisely that window, and the negative-pin race tests caught it. Of the raw spelling, because that is the object the read will open. Where normalisation changed the string the two spellings can in principle name different files -- both inside the root, since both are checked -- and then the normalized key carries the raw file's identity. A read that somehow resolved to the normalized spelling would fail its identity comparison and refuse: wrong-but-closed, which is the direction a confinement gate is allowed to be wrong in. A target that does not exist (or cannot be stat'd) yields no identity: a spec may legitimately name a missing file, and that read must fail as an ordinary "could not read" rather than be refused as a swap. `pinsFor` still records it, as ABSENT.
  const identity = identityOf(absRaw)
  // The realpath is computed ONCE here and handed back, so the caller can key a pin on it without a second realpathSync -- this gate's syscall cost stays at one stat plus one realpath per target.
  const realNative = realPathForContainment(abs)
  // Fail CLOSED when either side is unresolvable. Neither can be compared to anything: the only string available is the caller's own spelling, and admitting a path because it LOOKS like it is under the root is what this gate exists to prevent. `real` still reports the caller's spelling so the refusal message names the path the caller asked for. Which side failed is reported, not just that one did. Collapsing both into the ordinary out-of-root refusal tells an operator whose workspace root has become unreadable -- an unmounted share, a deleted cwd, a permission change on a parent -- that the file they asked for is outside their project, which sends them looking for a traversal that never happened.
  if (rootReal === null) return { inside: false, reason: 'unresolvable-root', pins: NO_CHECK_PINS }
  if (realNative === null) return { inside: false, reason: 'unresolvable-target', pins: NO_CHECK_PINS }
  const root = forCompare(normalizePath(rootReal))
  const under = (real: string): boolean => {
    const r = forCompare(normalizePath(real))
    return r === root || r.startsWith(root.endsWith('/') ? root : root + '/')
  }
  if (!under(realNative)) return { inside: false, reason: 'outside', pins: NO_CHECK_PINS }

  // The spelling CHECKED above is the normalized one. The spelling the handler forwards, and that the read layer therefore resolves, is the caller's raw one -- `confineTargets` passes the argument through byte-for-byte on purpose, so that a normalisation step here cannot validate a different string than the one that gets read. That protects against the gate being LOOSER than the reader. It does nothing about the reverse, and the reverse was reached: `normalizePath` used to rewrite the WSL mount form `/mnt/c/x` to `c:/x` on every platform, and it still rewrites backslashes to slashes there, so the two spellings can name different files. On POSIX `c:/x` is a RELATIVE path, so the gate resolved `/mnt/c/Users/victim/.ssh/id_rsa` to `<root>/c:/Users/...` and approved it, while the reader kept the absolute original and read the real file. The identity pin did not help: it was keyed on the spelling the gate invented, so the read's lookup missed and degraded to an unpinned raw read. So both spellings are required to land inside. The second resolution is skipped whenever normalisation was a no-op for `path.resolve`, which is the ordinary case.
  if (absRaw === abs) return { inside: true, reason: 'inside', pins: pinsFor(abs, realNative, identity) }

  const realRaw = realPathForContainment(absRaw)
  if (realRaw === null) return { inside: false, reason: 'unresolvable-target', pins: NO_CHECK_PINS }
  if (!under(realRaw)) return { inside: false, reason: 'outside', pins: NO_CHECK_PINS }

  // BOTH spellings get pinned, each with its own identity, and this is the whole reason `pins` is built here instead of by the caller. The read layer resolves the RAW target, so `pinKey(absRaw)` is the key it looks up; pinning only the normalized spelling left that lookup missing, and a miss does not fail closed -- it degrades silently to an unpinned raw read, switching off the identity check and the ABSENT_PIN race guard for the whole request while the gate still reported success. That is not a hypothetical for the WSL mount form: with a project root of `/mnt/c/workspace`, an ordinary in-root target `/mnt/c/workspace/a.txt` normalizes to the synthetic `/mnt/c/workspace/c:/workspace/a.txt`, which nothing ever opens, so EVERY read under such a root was unpinned (measured on Linux, 2026-09-13). Both share the one identity stat'd above, for the reason given there.
  return { inside: true, reason: 'inside', pins: [...pinsFor(abs, realNative, identity), ...pinsFor(absRaw, realRaw, identity)] }
}

/** Every file part one spec can open: {@link specFilePart}'s, plus each shorter prefix ending at an earlier `::`, because runSection's findSectionSeparator falls back to the first `::` that leaves a real file when the last one does not (a heading such as `Foo::bar()`); checking all of them keeps this gate a superset of what the execution layer may open, so an in-root directory behind the last `::` cannot vouch for an outside file before an earlier one. */
function specFileCandidates(spec: string): string[] {
  const file = specFilePart(spec)
  const out = [file]
  for (let idx = file.indexOf('::'); idx !== -1; idx = file.indexOf('::', idx + 1)) if (idx > 0) out.push(file.slice(0, idx))
  return out
}

/** Either every target passed confinement (`targets` is what the caller must forward to its `run*` call, `pins` what it must install around it via {@link withConfinedRead}), or the call is refused. */
type ConfinementResult =
  | { readonly ok: true; readonly targets: readonly string[]; readonly pins: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly refusal: CallToolResult }

// Shared empty pin set for the confinement-disabled path, so `withPinnedReads` installs a map that can never match and the read helpers stay on their unmodified branch. A frozen-by-convention module constant rather than a fresh Map per call: it is only ever read.
const NO_PINS: ReadonlyMap<string, string> = new Map<string, string>()

/** CONFINEMENT INVARIANT: a handler must pass `targets` from this function's own return value to its `run*` call, never the raw argument it validated -- the value checked and the value used must be the same reference, or a future normalisation step (trim, comma-strip, `@`/`::` parsing -- four such variants have shipped and been fixed individually in this function's history) reintroduces the bypass by construction. Comma-separated multi-file specs are checked part by part: one out-of-root member must reject the whole call, or the confinement is trivially bypassed by appending an in-root path. Each part is validated and forwarded byte-for-byte identical -- no trimming: `specFilePart`, and the `parseReadSpec`/`resolveSymbolSpec` execution layer it mirrors, never trim either, so trimming here would (as it did) validate a different string than the one that gets read. */
/** The refusal a failed containment check produces. All three are refusals and all three are final -- the distinction is diagnostic, not a difference in what the tool will do. A blocked read caused by an unreadable workspace root used to arrive worded as a traversal refusal, which is the one message guaranteed to send an operator hunting for an attack instead of at their mount. */
function refusalText(file: string, resolvedRoot: string, reason: ContainmentReason, projectRootWasOmitted = false): string {
  const escapeHatch = 'Set mcp.confine_reads_to_project_root = false (or TOKEN_GOAT_MCP_CONFINE_READS=0) to allow cross-root reads.'
  const omittedNote = projectRootWasOmitted
    ? ` Note: projectRoot was omitted and defaulted to server process cwd ${echoedValue(resolvedRoot)}. Pass projectRoot: "<workspace-path>" if your target is in another directory.`
    : ''
  if (reason === 'unresolvable-root') {
    return (
      `refused: the project root ${echoedValue(resolvedRoot)} could not be resolved, so no path can be confirmed to sit inside it. ` +
      'This is a broken workspace root -- an unmounted share, a deleted directory, or a permission change on a parent -- not a request to read outside the project.' +
      omittedNote
    )
  }
  if (reason === 'unresolvable-target') {
    return (
      `refused: ${echoedValue(file)} could not be resolved to a real location, so it cannot be confirmed to sit inside the project root. ` +
      'A symlink loop, a permission error on a parent directory, or a path past the operating system\'s length limit all produce this. ' +
      'The check fails closed rather than falling back to comparing the text of the path.' +
      omittedNote
    )
  }
  // Names the root rather than saying "the workspace", and says whose choice it was. The old wording -- "the MCP tools are confined to the workspace" -- described a boundary that only exists once an operator sets `mcp.allowed_roots`, which defaults to empty (config.ts). Until then the caller picks the root per call, so what this refusal proves is that the target did not sit inside the root THIS call named, not that the tools cannot reach outside some workspace. An operator reading the old sentence in a log would have taken the stronger guarantee from it.
  const rootScope =
    loadConfig().mcp.allowed_roots.length === 0
      ? 'Each call is confined to the projectRoot it names, and that root comes from the caller: set mcp.allowed_roots (or TOKEN_GOAT_MCP_ALLOWED_ROOTS) to pin which roots may be named at all.'
      : 'Each call is confined to the projectRoot it names, which must itself sit inside mcp.allowed_roots.'
  return `refused: ${echoedValue(file)} is outside the project root ${echoedValue(resolvedRoot)}. ${rootScope} ${escapeHatch}${omittedNote}`
}

function confineTargets(targets: readonly string[], resolvedRoot: string, splitCommas = true, projectRootWasOmitted = false, parseSpecs = true): ConfinementResult {
  // The allowlist is NOT checked here any more -- it moved to assertRootAllowed, called from resolveToolRoot, so it applies to every tool and is independent of this setting. See its doc comment for what that early return used to void.
  if (!loadConfig(resolvedRoot).mcp.confine_reads_to_project_root) return { ok: true, targets, pins: NO_PINS }
  const allowedRoots = loadConfig().mcp.allowed_roots
  const checked: string[] = []
  const pins = new Map<string, string>()
  for (const raw of targets) {
    const parts = splitCommas ? raw.split(',') : [raw]
    for (const part of parts) {
      const filesToCheck = parseSpecs ? specFileCandidates(part) : [part]
      for (const file of filesToCheck) {
        if (file === '') continue
        let check = checkWithinProjectRoot(file, resolvedRoot)
        if (!check.inside) {
          for (const allowed of allowedRoots) {
            const altCheck = checkWithinProjectRoot(file, allowed, resolvedRoot)
            if (altCheck.inside) {
              check = altCheck
              break
            }
          }
        }
        if (!check.inside) {
          for (const aux of [...getStandardAuxiliaryRoots(), ...editorAssetRoots()]) {
            const auxCheck = checkWithinProjectRoot(file, aux, resolvedRoot)
            if (auxCheck.inside) {
              check = auxCheck
              break
            }
          }
        }
        if (!check.inside) {
          return { ok: false, refusal: toCallToolResult({ text: refusalText(file, resolvedRoot, check.reason, projectRootWasOmitted), code: 1 }) }
        }
        // Pin what was just validated, so the read can prove it opened that same object rather than a replacement swapped in behind the path afterwards. The set of keys comes from the check itself: it is the only thing that knows which spellings of the target it resolved, and a lookup that misses degrades silently to the unpinned behaviour rather than failing closed.
        for (const [key, identity] of check.pins) pins.set(key, identity)
      }
    }
    checked.push(splitCommas ? parts.join(',') : parts[0]!)
  }
  return { ok: true, targets: checked, pins }
}

/** Runs a gated handler body with the gate's identity pins installed, converting a swap detected at open time into the same shape of refusal an out-of-root target gets. The conversion is not cosmetic: without it a detected bypass escapes the tool as an unhandled MCP protocol error rather than a confinement decision the client can read. */
function withConfinedRead(pins: ReadonlyMap<string, string>, fn: () => CallToolResult): CallToolResult {
  try {
    return withPinnedReads(pins, fn)
  } catch (err) {
    if (err instanceof ConfinementIdentityError) {
      return toCallToolResult({
        text:
          `${err.message} The MCP tools are confined to the workspace. ` +
          'Set mcp.confine_reads_to_project_root = false (or TOKEN_GOAT_MCP_CONFINE_READS=0) to allow cross-root reads.',
        code: 1,
      })
    }
    throw err
  }
}

/** Adds the call's notes to its result: a second text block with `json: true`, else lines after the first block's text. */
function withNotes(result: CallToolResult, call: CallNotes): CallToolResult {
  const notes = call.notes.join('\n').trim()
  const first = result.content?.[0]
  if (notes === '' || !first || first.type !== 'text') return result
  const rest = result.content.slice(1)
  if (call.json) return { ...result, content: [first, { type: 'text', text: notes }, ...rest] }
  return { ...result, content: [{ ...first, text: `${first.text}\n${notes}` }, ...rest] }
}

function noteOmittedProjectRoot(result: CallToolResult, root: string, projectRootWasOmitted: boolean): CallToolResult {
  if (!projectRootWasOmitted) return result
  if (!isIndexEmptyForProject(globalDbPath(), root)) return result
  const note = `\n(Note: projectRoot was omitted and defaulted to server cwd ${echoedValue(root)}, which has no files indexed. Pass projectRoot: "<workspace-path>" to target your workspace.)`
  const call = callNotes.getStore()
  if (call?.json === true) {
    call.notes.push(note.trim())
    return result
  }
  const contents = result.content
  if (!Array.isArray(contents)) return result
  for (const item of contents) {
    if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
      if (!item.text.includes('projectRoot was omitted')) {
        item.text += note
      }
    }
  }
  return result
}

/** Builds the MCP server and registers every tool listed in tests/mcp_server.test.ts's TOOL_NAMES, which is asserted against a live listTools() call. Does not connect a transport. Async purely so the protocol layer and `zod` load here rather than at module scope. cli.ts already defers this whole module behind `await import('./mcp_server.js')` and says so, but that only defers token-goat's own code: a static `import` of a package gets hoisted to the top of the bundle, where ESM evaluates it before anything runs, and code splitting can only keep a module out of the startup chunk if the edge reaching it is dynamic. This once cost 181ms and 131 module file loads on every invocation of the binary -- `--version`, every hook Claude Code fires on every tool call, every test that spawns the bundle -- to serve the one command that is an MCP server. Keep both loads inside this function; a static import here is not local to this file. */
/** The set of tools to register, from `TOKEN_GOAT_MCP_TOOLS`, or DEFAULT_MCP_TOOLS when it is unset. An explicit value replaces the default entirely, so a user who already set a list keeps exactly that list, and naming a tool the default leaves out (or all eighteen) is how it is switched back on. Every tool's name, description, and full JSON input schema is sent to the model on every single request for the life of the session -- measured on this server's own `tools/list` output, the full surface is ~12.7 KB, roughly 3k tokens, and the schemas outweigh the descriptions. A harness using token-goat for two or three lookups pays for all eighteen. This is the lever for that, and it is a filter rather than a redesign because trimming descriptions is the wrong cut: they are what steers a model to the right tool, and a surface that is cheap and unusable costs more than one that is expensive and correct. Deny by omission: an unknown name can only fail to match a tool, never invent one, so a typo shrinks the surface rather than widening it. That failure is silent by nature -- a smaller tool list looks exactly like a correctly-filtered one -- so an unmatched name is reported on stderr (never stdout, which carries the JSON-RPC stream). An empty or whitespace-only value is treated as unset rather than as "register nothing": a server with zero tools is useless, so that value is far more likely an unset variable expanding to nothing than a deliberate request for a dead server. */
export function mcpToolAllowlist(): Set<string> {
  const names = envStrList(ENV_KEYS.MCP_TOOLS, [], ',')
  return new Set(names.length === 0 ? DEFAULT_MCP_TOOLS : names)
}

export async function createMcpServer(): Promise<McpServer> {
  const [{ McpServer }, { z }] = await Promise.all([import('./mcp_jsonrpc.js'), import('zod')])
  const server = new McpServer({ name: 'token-goat', version: VERSION })
  rememberStartedBuild()
  // Every call here names its own project root, so no printed path is looked up above it.
  disableProjectRootFallback()

  // Applied by wrapping `registerTool` rather than guarding each of the registration calls below. A per-call guard is a list that has to be extended by hand every time a tool is added, and the omission ships silently -- the new tool simply ignores the allowlist and nobody sees it. Here a tool cannot be registered without passing the filter, so a tool added later is covered by construction rather than by remembering.
  const allowlist = mcpToolAllowlist()
  const matched = new Set<string>()
  const registerAll = server.registerTool.bind(server)
  server.registerTool = ((name: string, definition: never, handler: never) => {
    if (!allowlist.has(name)) return
    matched.add(name)
    const run = handler as (...a: unknown[]) => unknown
    registerAll(
      name,
      definition,
      (async (...a: unknown[]) => {
        const call: CallNotes = { json: typeof a[0] === 'object' && a[0] !== null && (a[0] as { json?: unknown }).json === true, notes: [] }
        try {
          const result = (await callNotes.run(call, () => run(...a))) as CallToolResult
          return withNotes(result, call)
        } catch (err) {
          // A throw becomes an isError result at the protocol layer with only its message; notes already said would be lost there, so they ride with it here.
          if (call.notes.length === 0) throw err
          return withNotes({ content: [{ type: 'text', text: displaySafeFailureText(extractErrorMessage(err)) }], isError: true }, call)
        }
      }) as never,
    )
  }) as typeof server.registerTool
  // Deferred one tick so it runs after every registration below, and reported at startup rather than at exit: a stdio server lives as long as its client, so a typo surfaced on shutdown is one the operator debugs for the whole session first. `unref` so this never holds the process open on its own.
  setTimeout(() => {
    const unmatched = [...allowlist].filter((n) => !matched.has(n))
    if (unmatched.length > 0) {
      process.stderr.write(`token-goat: ${ENV_KEYS.MCP_TOOLS} names no such tool: ${unmatched.join(', ')}\n`)
    }
  }, 0).unref()

  // One wording for every tool: it is repeated in each schema of every tools/list, which a client puts in the model's context on each turn.
  const projectRootField = z.string().optional().describe("absolute workspace root; defaults to the server's cwd, which may not be your workspace")

  server.registerTool(
    'symbol',
    {
      description: 'Search for a symbol by name across the indexed project.',
      inputSchema: {
        name: z.string().describe('symbol name to search for'),
        limit: z.number().int().positive().max(MCP_MAX_LIMIT).optional().describe('max results (default: 20)'),
        file: z.string().optional().describe('restrict to one file'),
        kind: z.string().optional().describe('restrict to one kind (function, class, ...)'),
        json: z.boolean().optional().describe('output as JSON'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { name, limit, file, kind, json, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, file ? [file] : (name ? [name] : undefined))
      let confinedFile = file
      let pins = NO_PINS
      if (file !== undefined) {
        const gate = confineTargets([file], root, true, projectRootWasOmitted)
        if (!gate.ok) return gate.refusal
        confinedFile = gate.targets[0]
        pins = gate.pins
      }
      return noteOmittedProjectRoot(
        withConfinedRead(pins, () =>
          toCallToolResult(
            runSymbol({
              name,
              limit: limit ?? 20,
              ...(confinedFile !== undefined ? { file: confinedFile } : {}),
              ...(kind !== undefined ? { kind } : {}),
              ...(json === true ? { json: true } : {}),
              projectRoot: root,
            }),
          ),
        ),
        root,
        projectRootWasOmitted,
      )
    },
  )

  server.registerTool(
    'read',
    {
      description:
        "Read a symbol's full body (file::symbol), several from one file (file::a,b), a line range (file@N-M, file@N), or a file.",
      inputSchema: {
        spec: z.string().describe('file::symbol, file::a,b, file@N-M, file@N, or a file path'),
        json: z.boolean().optional().describe('output as JSON'),
        forceRefresh: z.boolean().optional().describe('reparse file from disk before querying (ignore stale index)'),
        stats: z.boolean().optional().describe('add per-symbol reference count and doc-coverage flag'),
        projectRoot: projectRootField,
      },
      // What readOnlyHint claims here, once, for all fifteen tools that carry it: the caller's own environment is untouched -- the project's files, and anything the caller would notice missing. Three things these tools do are deliberately outside that. They append a row to token-goat's `stats` table. They may reparse a file whose index entry is stale, and enqueue it for the background indexer. Opening a database for the first time creates its schema. All three are token-goat's own derived state, rebuilt from the project on demand and worth nothing if deleted; calling a symbol lookup a writing tool on their account would cost the caller a confirmation prompt for every read while protecting nothing. A tool that touches anything the caller owns says so instead, and the guard beside this file measures which tools those are rather than trusting the claim.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { spec, json, forceRefresh, stats, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, [spec])
      const gate = confineTargets([spec], root, true, projectRootWasOmitted)
      if (!gate.ok) return gate.refusal
      return noteOmittedProjectRoot(
        withConfinedRead(gate.pins, () =>
          toCallToolResult(
            runRead({
              spec: gate.targets[0]!,
              ...(json === true ? { json: true } : {}),
              ...(forceRefresh === true ? { forceRefresh: true } : {}),
              ...(stats === true ? { stats: true } : {}),
              projectRoot: root,
            }),
          ),
        ),
        root,
        projectRootWasOmitted,
      )
    },
  )

  server.registerTool(
    'section',
    {
      description: 'Read one section from a file, given a spec of the form file::Heading.',
      inputSchema: {
        spec: z.string().describe('file::Heading'),
        json: z.boolean().optional().describe('output as JSON'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { spec, json, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, [spec])
      const gate = confineTargets([spec], root, true, projectRootWasOmitted)
      if (!gate.ok) return gate.refusal
      return noteOmittedProjectRoot(
        withConfinedRead(gate.pins, () =>
          toCallToolResult(
            runSection({
              spec: gate.targets[0]!,
              ...(json === true ? { json: true } : {}),
              projectRoot: root,
            }),
          ),
        ),
        root,
        projectRootWasOmitted,
      )
    },
  )

  server.registerTool(
    'skeleton',
    {
      description: 'List all symbols in a file without bodies (name, kind, line range).',
      inputSchema: {
        file: z.string().describe('file path'),
        json: z.boolean().optional().describe('output as JSON'),
        minLines: z.number().int().nonnegative().max(MCP_MAX_MIN_LINES).optional().describe('only show symbols at least N lines long'),
        forceRefresh: z.boolean().optional().describe('reparse file from disk before querying (ignore stale index)'),
        stats: z.boolean().optional().describe('add per-symbol reference count and doc-coverage flag'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { file, json, minLines, forceRefresh, stats, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, [file])
      const gate = confineTargets([file], root, true, projectRootWasOmitted)
      if (!gate.ok) return gate.refusal
      return noteOmittedProjectRoot(
        withConfinedRead(gate.pins, () =>
          toCallToolResult(
            runSkeleton({
              file: gate.targets[0]!,
              ...(json === true ? { json: true } : {}),
              ...(minLines !== undefined ? { minLines } : {}),
              ...(forceRefresh === true ? { forceRefresh: true } : {}),
              ...(stats === true ? { stats: true } : {}),
              projectRoot: root,
            }),
          ),
        ),
        root,
        projectRootWasOmitted,
      )
    },
  )

  server.registerTool(
    'outline',
    {
      description: 'List symbols in a file with line ranges and docstrings.',
      inputSchema: {
        file: z.string().describe('file path'),
        json: z.boolean().optional().describe('output as JSON'),
        minLines: z.number().int().nonnegative().max(MCP_MAX_MIN_LINES).optional().describe('only show symbols at least N lines long'),
        forceRefresh: z.boolean().optional().describe('reparse file from disk before querying (ignore stale index)'),
        stats: z.boolean().optional().describe('add per-symbol reference count and doc-coverage flag'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { file, json, minLines, forceRefresh, stats, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, [file])
      const gate = confineTargets([file], root, true, projectRootWasOmitted)
      if (!gate.ok) return gate.refusal
      return noteOmittedProjectRoot(
        withConfinedRead(gate.pins, () =>
          toCallToolResult(
            runOutline({
              file: gate.targets[0]!,
              ...(json === true ? { json: true } : {}),
              ...(minLines !== undefined ? { minLines } : {}),
              ...(forceRefresh === true ? { forceRefresh: true } : {}),
              ...(stats === true ? { stats: true } : {}),
              projectRoot: root,
            }),
          ),
        ),
        root,
        projectRootWasOmitted,
      )
    },
  )

  server.registerTool(
    'semantic',
    {
      description:
        'Semantic search over the indexed project; falls back to full-text search without an embedding index.',
      inputSchema: {
        query: z.string().describe('natural-language search query'),
        limit: z.number().int().positive().max(MCP_MAX_LIMIT).optional().describe('max results (default: 20)'),
        grep: z.string().optional().describe('only hits whose file path matches this regex (a literal substring if it is not valid regex)'),
        excludeTests: z.boolean().optional().describe('hide hits in test files'),
        preflight: z.boolean().optional().describe('report whether embeddings are ready, instead of searching'),
        warm: z.boolean().optional().describe('load the embedding model before the query'),
        json: z.boolean().optional().describe('output as JSON'),
        projectRoot: projectRootField,
      },
      // openWorldHint stays false although a first call on a machine with no cached model downloads one over the network: what this tool interacts with is the local index, and the download provisions the tool rather than being the tool reaching out. A client reading `true` here would take it as "this searches the internet", which is the wrong warning.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const { query, limit, grep, excludeTests, preflight, warm, json, projectRoot } = args
      const root = resolveToolRoot(projectRoot)
      const notices: string[] = []
      const answered = noteOmittedProjectRoot(
        toCallToolResult(
          await runSemantic(query, {
            noticeSink: notices,
            ...(limit !== undefined ? { limit } : {}),
            ...(grep !== undefined ? { grep } : {}),
            ...(excludeTests === true ? { excludeTests: true } : {}),
            ...(preflight === true ? { preflight: true } : {}),
            ...(warm === true ? { warm: true } : {}),
            ...(json === true ? { json: true } : {}),
            projectRoot: root,
          }),
        ),
        root,
        projectRoot === undefined,
      )
      // The notices stay out of the result text on purpose: they are about the search, not part of it, so they ride in a block of their own.
      if (notices.length === 0) return answered
      return { ...answered, content: [...answered.content, { type: 'text', text: forClient(displaySafeFailureText(notices.join('\n'))) }] }
    },
  )

  server.registerTool(
    'index_status',
    {
      description:
        'Whether the project index can be trusted now: indexed at all, file and symbol counts, reindex queue depth, worker alive, ' +
        'and embeddings available (without them semantic falls back to full-text search). Call it when another token-goat tool ' +
        'returns nothing, to tell "no match" from "index not ready".',
      inputSchema: {
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const { projectRoot } = args
      const rootDir = resolveToolRoot(projectRoot)
      const dbPath = globalDbPath()
      const databaseExists = fs.existsSync(dbPath)

      let fileCount = 0
      let symbolCount = 0
      let queryError: string | undefined
      if (databaseExists) {
        try {
          const counts = getProjectIndexCounts(dbPath, rootDir)
          fileCount = counts.fileCount
          symbolCount = counts.symbolCount
        } catch (err) {
          queryError = extractErrorMessage(err)
        }
      }

      const resolvedDataDir = dataDir()
      const dirtyQueueDepth = pendingDirtyPathKeys(resolvedDataDir).size
      const workerAlive = isWorkerRunning(resolvedDataDir)
      const indexCoverage = databaseExists && queryError === undefined ? indexCoverageLine(dbPath, rootDir) : undefined

      let embeddingsAvailable = false
      let vectorsLoaded: boolean | undefined
      let coverage: { indexedFiles: number; embeddedFiles: number } | undefined
      if (databaseExists && queryError === undefined) {
        try {
          embeddingsAvailable = embeddingsDepsAvailable(getDb(dbPath))
          coverage = getEmbeddingCoverage(dbPath, rootDir)
          vectorsLoaded = chunkVectorsTableExists(getDb(dbPath))
        } catch {
          embeddingsAvailable = false
        }
      }
      const embeddingsEnabled = loadConfig(rootDir).indexing?.embeddings_enabled ?? true
      const preflight = await checkSemanticReadiness({
        projectRoot: rootDir,
        ...(coverage !== undefined ? { coverage } : {}),
        ...(vectorsLoaded !== undefined ? { vectorsLoaded } : {}),
      })

      const status = {
        projectRoot: rootDir,
        databaseExists,
        indexedForProject: fileCount > 0,
        fileCount,
        symbolCount,
        ...(queryError !== undefined ? { queryError } : {}),
        ...(indexCoverage !== undefined ? { indexCoverage } : {}),
        dirtyQueueDepth,
        workerAlive,
        embeddingsEnabled,
        embeddingsAvailable,
        embeddingPreflight: preflight.status,
        embeddingPreflightSummary: preflight.summary,
        ...(preflight.actionRequired !== undefined ? { embeddingPreflightAction: preflight.actionRequired } : {}),
      }
      return toCallToolResult({ text: displaySafeJson(status), code: 0 })
    },
  )

  server.registerTool(
    'refs',
    {
      description:
        'Find references to symbols. An unambiguous TypeScript symbol is type-resolved, dropping same-named symbols; anything else matches by name.',
      inputSchema: {
        spec: z.string().describe('file::symbol, symbol, a,b,c, or file::a,b'),
        callers: z.boolean().optional().describe('group references by their enclosing caller symbol'),
        limit: z.number().int().positive().max(MCP_MAX_LIMIT).optional().describe('max results'),
        top: z
          .number()
          .int()
          .positive()
          .max(MCP_MAX_LIMIT)
          .optional()
          .describe(
            'list only the top N files by reference count, instead of every reference',
          ),
        json: z.boolean().optional().describe('output as JSON'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { spec, callers, limit, top, json, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, [spec])
      const gate = confineTargets([spec], root, true, projectRootWasOmitted)
      if (!gate.ok) return gate.refusal
      if (projectRootWasOmitted && isIndexEmptyForProject(globalDbPath(), root)) {
        return toCallToolResult({
          text: `Error: projectRoot was omitted and defaulted to server cwd ${echoedValue(root)}, which has no files indexed. Pass projectRoot: "<workspace-path>" to target your workspace.`,
          code: 1,
        })
      }
      return withConfinedRead(gate.pins, () =>
        toCallToolResultFromExitCode(() =>
          runRefs({
            spec: gate.targets[0]!,
            ...(callers === true ? { callers: true } : {}),
            ...(json === true ? { json: true } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(top !== undefined ? { top } : {}),
            projectRoot: root,
          }),
        ),
      )
    },
  )

  server.registerTool(
    'brief',
    {
      description:
        'Understand a symbol in one call: signature, location, token count, body, callers and containing doc section. ' +
        'Prefer it to read plus refs. Spec file::symbol, file::a,b or a.ts::x,b.ts::y; a bare name without a file is not accepted.',
      inputSchema: {
        spec: z
          .string()
          .describe('file::symbol, file::a,b, or a.ts::x,b.ts::y'),
        limit: z.number().int().positive().max(MCP_MAX_LIMIT).optional().describe('max callers to show (default: 20)'),
        json: z.boolean().optional().describe('output as JSON'),
        context: z.number().int().nonnegative().max(MCP_MAX_CONTEXT_LINES).optional().describe('call-site lines to show around each caller (default 0)'),
        excludeTests: z.boolean().optional().describe('hide callers in test files'),
        grep: z.string().optional().describe('only callers whose enclosing symbol matches this regex (a literal substring if it is not valid regex)'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { spec, limit, json, context, excludeTests, grep, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, [spec])
      const gate = confineTargets([spec], root, true, projectRootWasOmitted)
      if (!gate.ok) return gate.refusal
      return noteOmittedProjectRoot(
        withConfinedRead(gate.pins, () =>
          toCallToolResultFromExitCode(() =>
            runBrief({
              spec: gate.targets[0]!,
              ...(json === true ? { json: true } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(context !== undefined ? { context } : {}),
              ...(excludeTests === true ? { excludeTests: true } : {}),
              ...(grep !== undefined ? { grep } : {}),
              projectRoot: root,
            }),
          ),
        ),
        root,
        projectRootWasOmitted,
      )
    },
  )

  server.registerTool(
    'map',
    {
      description: 'Project overview: file count, languages, headline symbols, and recently modified files.',
      inputSchema: {
        compact: z.boolean().optional().describe('compact, low-token summary'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { compact, projectRoot } = args
      const root = resolveToolRoot(projectRoot)
      // The headline symbols come from the machine-wide index, so a root outside what indexing.cross_project_symbols = false admits is refused the way `symbol` refuses it.
      const projectDenial = resolveProjectConfinement(root).denial
      if (projectDenial !== null) return toCallToolResult({ text: projectDenial, code: 1 })
      const map = buildProjectMap(root, { compact: compact === true })
      const text = formatProjectMap(map, map.compact)
      // buildProjectMap/formatProjectMap don't self-report the way the run*() handlers above do, so this replicates cmdMap's stat-recording wiring in cli.ts (see project_runchanged_missing_stat / map_lookup) locally rather than importing cmdMap itself, since cmdMap also owns process.exitCode/stdout side effects this tool must not perform. The byte accounting -- and the recentFiles-vs-topSymbols path canonicalization the dedup depends on, which stays correct even when projectRoot differs from this server process's cwd -- lives in mapLookupBytesSaved, shared with cmdMap so the two accountings cannot drift.
      const bytesSaved = mapLookupBytesSaved(map, text)
      recordStat('map_lookup', bytesSaved, savedTokensFromBytes(bytesSaved))
      return toCallToolResult({ text, code: 0 })
    },
  )

  server.registerTool(
    'changed',
    {
      description: 'List files or symbols changed since a git ref.',
      inputSchema: {
        ref: z.string().optional().describe('git ref to compare against (default: HEAD~5)'),
        symbolMode: z.boolean().optional().describe('list symbols instead of files'),
        json: z.boolean().optional().describe('output as JSON'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { ref, symbolMode, json, projectRoot } = args
      return toCallToolResultFromExitCode(() =>
        runChanged({
          ...(ref !== undefined ? { ref } : {}),
          ...(symbolMode === true ? { symbolMode: true } : {}),
          ...(json === true ? { json: true } : {}),
          projectRoot: resolveToolRoot(projectRoot),
          projectRootResolved: true,
        }),
      )
    },
  )

  server.registerTool(
    'grep',
    {
      description: 'Regex search over files, caching nothing (session-aware grep).',
      inputSchema: {
        pattern: z.string().describe('regex pattern to search for'),
        path: z.array(z.string()).optional().describe('files or directories to search; defaults to this server process\'s cwd'),
        maxLines: z.number().int().positive().max(MCP_MAX_OUTPUT_LINES).optional().describe('max matching lines to print'),
        json: z.boolean().optional().describe('output as JSON'),
        recursive: z.boolean().optional().describe('descend into subdirectories (default: true)'),
        context: z.number().int().nonnegative().max(MCP_MAX_CONTEXT_LINES).optional().describe('lines of context to show before and after each match'),
        // runGrep takes no projectRoot of its own (its `path` array is its scope), so this field only names the root the confinement check is made against -- without it, a search rooted anywhere but the server process's cwd is refused.
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { pattern, path: searchPath, maxLines, json, recursive, context, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, searchPath)
      // Expand globs within the resolved root before confinement, so every expanded file/directory is checked against the root boundary and pinned.
      let targetsToCheck: string[]
      if (searchPath === undefined) {
        targetsToCheck = [root]
      } else {
        targetsToCheck = []
        for (const raw of searchPath) {
          if (raw.includes('*') || raw.includes('?') || raw.includes('{')) {
            const hits = expandGlobs(root, [raw])
            if (hits.length > 0) {
              for (const hit of hits) targetsToCheck.push(hit)
              continue
            }
          }
          targetsToCheck.push(raw)
        }
      }
      // grep's `path` elements are whole files/directories, never `file::symbol` specs, so each is checked verbatim -- no comma splitting, and no specFileCandidates symbol parsing (parseSpecs = false) so paths like 'leak::data.txt' are evaluated in full.
      const gate = confineTargets(targetsToCheck, root, false, projectRootWasOmitted, false)
      if (!gate.ok) return gate.refusal
      const confinedPath = searchPath === undefined ? undefined : [...gate.targets]
      return withConfinedRead(gate.pins, () =>
        toCallToolResultFromExitCode(() =>
          runGrep({
            pattern,
            ...(confinedPath !== undefined && confinedPath.length > 0 ? { path: confinedPath } : {}),
            ...(json === true ? { json: true } : {}),
            ...(maxLines !== undefined ? { maxLines } : {}),
            ...(recursive === false ? { recursive: false } : {}),
            ...(context !== undefined ? { context } : {}),
            projectRoot: root,
            pathsAreLiteral: true,
          }),
        ),
      )
    },
  )

  server.registerTool(
    'imports',
    {
      description: 'List the modules a file imports.',
      inputSchema: {
        file: z.string().describe('file path'),
        json: z.boolean().optional().describe('output as JSON'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { file, json, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, [file])
      const gate = confineTargets([file], root, true, projectRootWasOmitted)
      if (!gate.ok) return gate.refusal
      return withConfinedRead(gate.pins, () =>
        toCallToolResultFromExitCode(() =>
          runImports({ file: gate.targets[0]!, ...(json === true ? { json: true } : {}), projectRoot: root }),
        ),
      )
    },
  )

  server.registerTool(
    'exports',
    {
      description: 'List exported (public) symbols in a file.',
      inputSchema: {
        file: z.string().describe('file path'),
        json: z.boolean().optional().describe('output as JSON'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const { file, json, projectRoot } = args
      const projectRootWasOmitted = projectRoot === undefined
      const root = resolveToolRoot(projectRoot, [file])
      const gate = confineTargets([file], root, true, projectRootWasOmitted)
      if (!gate.ok) return gate.refusal
      return withConfinedRead(gate.pins, () =>
        toCallToolResultFromExitCode(() =>
          runExports({ file: gate.targets[0]!, ...(json === true ? { json: true } : {}), projectRoot: root }),
        ),
      )
    },
  )

  server.registerTool(
    'compress_text',
    {
      description: 'Compress arbitrary local text, persist it in the bounded local cache, and return an opaque recovery ID plus metadata.',
      inputSchema: {
        text: z.string().max(CONTENT_MAX_INPUT_CHARS).describe('text to compress'),
      },
      // destructiveHint is true for every tool that writes here, including the ones that only ever add: the store is bounded by item count and by total bytes, so a write can evict an earlier entry and leave a recovery id the caller is holding unredeemable. idempotentHint survives a repeat writing a fresh timestamp and another stats row, on the same reading of "its environment" set out on the read tool above.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) => toCallToolResult({ text: displaySafeJson(compressionPayload(compressText(args.text))), code: 0 }),
  )

  server.registerTool(
    'retrieve_text',
    {
      description: 'Retrieve original text from a token-goat compression ID.',
      inputSchema: {
        id: z.string().regex(/^tg_[0-9a-f]{16}$/).describe('opaque token-goat content ID'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => {
      const text = retrieveText(args.id)
      return text === null
        ? toCallToolResult({ text: describeUnreadableContent(args.id) ?? describeContentNamedInToolRoot(args.id) ?? (isContentExpired(args.id) ? `token-goat content ${args.id} expired: it is older than the local cache's age limit.` : `no token-goat content for id: ${args.id}`), code: 1 })
        : toRawCallToolResult({ text, code: 0 })
    },
  )

  server.registerTool(
    'handoff_create',
    {
      description: 'Create a bounded, project-local named compressed handoff for another agent.',
      inputSchema: {
        name: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe('handoff name'),
        text: z.string().max(CONTENT_MAX_INPUT_CHARS).describe('handoff text'),
        projectRoot: projectRootField,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) => {
      const created = createHandoff(args.name, args.text, resolveToolRoot(args.projectRoot))
      const answer = toCallToolResult({ text: displaySafeJson(created), code: 0 })
      // Further text blocks after the record, the way handoff_resolve adds its notes; the CLI prints these on stderr.
      const notes = namedContentNotes(created)
      return notes.length === 0 ? answer : { ...answer, content: [...answer.content, ...notes.map((text) => ({ type: 'text' as const, text }))] }
    },
  )

  server.registerTool(
    'handoff_resolve',
    {
      description: 'Resolve a project-local handoff compactly or in full. MCP does not intercept built-in file reads.',
      inputSchema: {
        name: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).describe('handoff name'),
        full: z.boolean().optional().describe('return full text instead of a compact payload'),
        projectRoot: projectRootField,
      },
      // Reads like a read, and is not one: resolving compactly runs the handoff text back through compressText, which stores the compact payload so the recovery id it hands back can be redeemed. A measurement, not a reading of this code -- the guard hashes the store's bytes around every tool call, and this is the tool it caught.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) => {
      const projectRoot = resolveToolRoot(args.projectRoot)
      const resolved = resolveHandoffDetailed(args.name, {
        projectRoot,
        ...(args.full === true ? { full: true } : {}),
      })
      if (resolved === null) return toCallToolResult({ text: describeMissingHandoff(args.name, projectRoot), code: 1 })
      const { result, olderCopies, unreadable } = resolved
      const answer = typeof result === 'string'
        ? toRawCallToolResult({ text: result, code: 0 })
        : toCallToolResult({ text: displaySafeJson(compressionPayload(result)), code: 0 })
      // A second text block, so the first stays exactly the handoff; the CLI prints the same note on stderr.
      const note = olderCopyNote(args.name, olderCopies, (contentId) => (mcpToolListed('retrieve_text') ? `the retrieve_text tool with id ${contentId}` : `content id ${contentId}`))
      const notes = [note, unreadableRecordNote(args.name, unreadable)].filter((n): n is string => n !== null)
      return notes.length === 0 ? answer : { ...answer, content: [...answer.content, ...notes.map((text) => ({ type: 'text' as const, text }))] }
    },
  )

  return server
}
