/** Every filesystem or network touch the VS Code relay makes BEFORE a handler runs must be gated. `tests/vscode_pre_handler_path_gate.test.ts` sweeps the handler REGISTRY, so it can only see code a registered pre_tool_use handler reaches. Three times now a pre-approval touch has been added ABOVE that line -- in `relay.ts` itself or in something it calls before `runHook` dispatches -- and been invisible to that sweep every time: 1. `view_image` stat'd a UNC or out-of-workspace path before approval; 2. every VS Code pre hook stat'd its path before approval (fixed 1c6368fd by the shared `vscode_path_gate` + a registry sweep -- which is exactly the guard that cannot see here); 3. `vscode_duplicate.ts::userScopeCopyIsRedundant` ran a bare `fs.existsSync` on a VS-Code-supplied `cwd`, which on Windows opens an SMB connection carrying an NTLM authentication attempt when that cwd is a UNC path, with no timeout on the in-process path. So this guard's population is the OTHER half: the call graph reachable from `relayInProcess` up to the first handler dispatch. Default is inverted -- an fs/net call in a function nobody has classified fails on arrival, and the author has to either route it through the path gate or name it here with a reason. A guard that only knows about touches somebody remembered to declare is the thing that failed three times. Of those three, only #3 is IN this population, and that is by construction rather than by omission: #1 and #2 both sat inside registered pre_tool_use handlers, which is the other guard's half of the relay. The two populations partition it -- everything up to `runHook` here, everything past it there -- so neither one alone would have caught all three, and the pair does. Scope limits, stated rather than papered over. Only DIRECT fs/net calls count. A function that passes a payload-derived path into a wrapper (`ensureDirSync`, `atomicWriteText`) is not flagged, because propagating "touches" transitively up the call graph makes every caller including `relayInProcess` red and the guard useless. All three historical instances were direct calls, so this is the shape that has actually recurred; a wrapper-laundered one would slip past. Resolution is by NAME through import statements: a call through a variable, a method on an object, or a dynamically imported module is not followed, and `calleeNames`-style matching over-approximates edges (a false edge only widens the population, which is the safe direction). The traversal stops at `runHook` because everything past it is the registry sweep's job. Being static, it says nothing about whether a gated call is gated CORRECTLY -- `tests/vscode_pre_handler_path_gate.test.ts` and `tests/vscode_duplicate.test.ts` cover that at runtime. I/O: reads `src/**\/*.ts` once and does no network, spawn, or write -- lefthook runs it pre-commit. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'
import { codeOnly, parseTopLevelFunctions } from './reachability.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC_DIR = path.join(HERE, '..', '..', 'src')

/** Node modules whose exports reach the filesystem or the network from inside this process. */
const TOUCHING_MODULES = /^(?:node:)?(?:fs|fs\/promises|net|tls|http|https|dgram|dns)$/

/** The dispatch boundary: everything past it belongs to tests/vscode_pre_handler_path_gate.ts. */
const DISPATCH = new Set(['runHook', 'handlersFor'])

interface Module {
  readonly fns: Map<string, string>
  /** Local name -> the module-relative file and original export name it came from. */
  readonly imports: Map<string, { file: string; name: string }>
  /** Local names bound to a whole touching module (`import * as fs from 'node:fs'`). */
  readonly namespaces: Set<string>
  /** Local names bound to a single touching-module export (`import { existsSync } from 'node:fs'`). */
  readonly bindings: Set<string>
}

function srcFiles(): string[] {
  const out: string[] = []
  ;(function walk(dir: string): void {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.ts')) out.push(p)
    }
  })(SRC_DIR)
  return out
}

function relOf(file: string): string {
  return path.relative(SRC_DIR, file).replace(/\\/g, '/')
}

function parseModule(rel: string, code: string): Module {
  const fns = new Map<string, string>()
  for (const fn of parseTopLevelFunctions(code)) fns.set(fn.name, fn.body)
  const imports = new Map<string, { file: string; name: string }>()
  const namespaces = new Set<string>()
  const bindings = new Set<string>()

  const importRe = /import\s+(type\s+)?([\s\S]*?)\s+from\s+'([^']+)'/g
  let m: RegExpExecArray | null
  while ((m = importRe.exec(code)) !== null) {
    if (m[1] !== undefined) continue // `import type` binds no value
    const clause = (m[2] ?? '').trim()
    const spec = m[3] ?? ''
    const touching = TOUCHING_MODULES.test(spec)
    if (clause.startsWith('* as ')) {
      if (touching) namespaces.add(clause.slice(5).trim())
      continue
    }
    if (!clause.startsWith('{')) continue
    for (const part of clause.replace(/^\{/, '').replace(/\}$/, '').split(',')) {
      const t = part.trim()
      if (t === '' || t.startsWith('type ')) continue
      const [orig, alias] = t.split(/\s+as\s+/).map((s) => s.trim())
      const local = alias ?? orig
      if (local === undefined || orig === undefined) continue
      if (touching) {
        bindings.add(local)
      } else if (spec.startsWith('.')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec.replace(/\.js$/, '.ts')))
        imports.set(local, { file: target, name: orig })
      }
    }
  }
  return { fns, imports, namespaces, bindings }
}

function loadModules(): Map<string, Module> {
  const mods = new Map<string, Module>()
  for (const file of srcFiles()) {
    const rel = relOf(file)
    mods.set(rel, parseModule(rel, fs.readFileSync(file, 'utf8')))
  }
  return mods
}

interface Visited {
  readonly key: string
  readonly file: string
  readonly name: string
  readonly body: string
  readonly touches: readonly string[]
  /** Keys of the pre-dispatch functions that call this one. */
  readonly callers: Set<string>
}

/** Which fs/net calls `body` makes directly, given the touching names `mod` bound. */
function touchesIn(body: string, mod: Module): string[] {
  const hits = new Set<string>()
  for (const ns of mod.namespaces) {
    const re = new RegExp(`\\b${ns}\\.(\\w+)\\s*\\(`, 'g')
    let m: RegExpExecArray | null
    while ((m = re.exec(body)) !== null) hits.add(`${ns}.${m[1] ?? ''}`)
  }
  for (const b of mod.bindings) {
    if (new RegExp(`\\b${b}\\s*\\(`).test(body)) hits.add(b)
  }
  return [...hits].sort()
}

/** Every function reachable from `relayInProcess` before the handler registry takes over. */
function preDispatchClosure(mods: Map<string, Module>): Visited[] {
  const out = new Map<string, Visited>()
  const stack: Array<[string, string, string | undefined]> = [['relay.ts', 'relayInProcess', undefined]]
  while (stack.length > 0) {
    const [file, name, from] = stack.pop() as [string, string, string | undefined]
    const key = `${file}::${name}`
    const already = out.get(key)
    if (already !== undefined) {
      if (from !== undefined) already.callers.add(from)
      continue
    }
    const mod = mods.get(file)
    if (mod === undefined) continue
    const raw = mod.fns.get(name)
    if (raw === undefined) continue
    const body = codeOnly(raw)
    const visited: Visited = { key, file, name, body, touches: touchesIn(body, mod), callers: new Set(from === undefined ? [] : [from]) }
    out.set(key, visited)
    const callRe = /\b([A-Za-z_]\w*)\s*\(/g
    let m: RegExpExecArray | null
    while ((m = callRe.exec(body)) !== null) {
      const callee = m[1] as string
      if (DISPATCH.has(callee)) continue
      if (mod.fns.has(callee)) {
        stack.push([file, callee, key])
        continue
      }
      const im = mod.imports.get(callee)
      if (im !== undefined && mods.has(im.file)) stack.push([im.file, im.name, key])
    }
  }
  return [...out.values()]
}

/** Routed through the shared VS Code path gate, or through its UNC/device rejection directly. */
function isGated(body: string): boolean {
  return /preToolPathDeclined|vscodePathAllowed|isUncOrDevicePath/.test(body)
}

/** A leaf reader is classified when every pre-dispatch caller gated the path first. This is the one inference the guard makes, and it is deliberately not transitive: a single ungated caller re-reds the leaf. That coupling is the point -- deleting the gate line from `userScopeCopyIsRedundant` turns `readCopilotHooksOwners` red without anyone having to remember to also remove an exemption for it. */
function isGatedByEveryCaller(v: Visited, byKey: Map<string, Visited>): boolean {
  if (v.callers.size === 0) return false
  return [...v.callers].every((c) => {
    const caller = byKey.get(c)
    return caller !== undefined && isGated(caller.body)
  })
}

function unclassifiedTouchers(): string[] {
  const closure = preDispatchClosure(loadModules())
  const byKey = new Map(closure.map((v) => [v.key, v]))
  return closure
    .filter((v) => v.touches.length > 0 && !isGated(v.body) && !isGatedByEveryCaller(v, byKey) && !EXEMPT.has(v.key))
    .map((v) => `${v.key} -> ${v.touches.join(', ')}`)
}

/** Touching functions that are allowed to reach fs/net before dispatch, each with the reason it is not a pre-approval hazard. The bar for an entry: the path it touches must NOT be derived from the hook payload. A path the harness or the model supplied belongs behind the gate, not on this list. Add an entry only with the reason written out -- an unexplained exemption reads as a decision and is worse than a gap. */
const EXEMPT: ReadonlyMap<string, string> = new Map([
  ['constants.ts::mayRaiseDefaultIndex', 'stats only <package root>/.git, where the root is this bundle\'s own install location (runningPackageRoot) or null; it runs on the DDL branch of an old-index open and in the hook-server and worker start checks, and no path comes from a payload'],
  ['constants.ts::runningPackageRoot', 'realpaths this module\'s import.meta.url and reads package.json files walking up from it; the start is the bundle\'s own install location, never a payload path'],
  ['constants.ts::ensureDataDirPrivate', 'mkdir/chmod/stat only on dataDir() unless a caller names a folder; every pre-dispatch caller passes none (the one that names a folder is the index command, which no payload reaches), and dataDir() is derived from the environment and never from a payload'],
  ['constants.ts::ensureHomeDirPrivate', 'the same helper for the other root: takes no argument, and mkdir/chmod/stat only on tokenGoatHome(), which is TOKEN_GOAT_HOME or $HOME/.token-goat and never a payload path'],
  ['session_store.ts::readCompactedAtEpoch', 'reads one sidecar named by sessionSidecarPath(base session id, COMPACTED_AT_SUFFIX) under tokenGoatHome(), an env-derived root; the session id is sanitized to a stem and containment-checked there, and the read returns a few bytes parsed as a number'],
  ['session_store.ts::readDiskStateForMerge', 'reads the path saveSessionState computed, same tokenGoatHome() provenance and the same sanitization'],
  ['worker_lifecycle.ts::writeWorkerErrorLine', 'appends one bounded line to worker-errors.log under the dir session_store.ts passes (dataDir(), env-derived); the file name is fixed by workerErrorLogPath and no part of the path or the line comes from a payload path'],
  ['worker_lifecycle.ts::logSize', 'stats the same fixed worker-errors.log path writeWorkerErrorLine was given, to decide on rotation; the path is dataDir() plus a constant name'],
  ['db_write_marks.ts::keepNewestHalf', 'stats, reads the tail of and atomically rewrites the one log path its callers pass: dataDir() + lock-holders.log, stats-write-failed.log or worker-errors.log (constant names under dataDir()), never a value from the hook payload'],
  ['vscode_duplicate.ts::alreadyClaimed','exclusive-creates one marker under markerDir() (dataDir()); its basename is a hash of (session_id, event, timestamp), not a path'],
  ['vscode_duplicate.ts::pruneMarkers', 'readdir/stat/rm inside markerDir() only'],
  ['bridges/created_ledger_read.ts::readLedger', 'reads the created-configs ledger inside dataDir(); its whole purpose is to be a file no clone can reach'],
  ['path_containment.ts::resolveThroughLinks', 'the realpath/readlink containment primitive isInsideRoot -- and therefore the path gate itself -- is built out of; gating it would be circular'],
  ['util.ts::ensureDirSync', 'generic mkdir primitive: it touches only the path its caller supplies, so the caller is where a payload path has to be classified'],
  ['process_util.ts::resolveSymlinkChain', "atomicWriteCore's lstat/readlink walk of the destination its caller supplies, same reasoning as ensureDirSync"],
  ['util.ts::atomicWriteCore','generic write primitive, same reasoning as ensureDirSync'],
  ['util.ts::withFileLock', 'generic lockfile primitive, same reasoning as ensureDirSync'],
  ['util.ts::lockAbandoned', "withFileLock's staleness check on the lock path its caller supplies, same reasoning as ensureDirSync"],
  ['util.ts::stealAbandoned', "withFileLock's steal of an abandoned lock, on that lock path and a guard file beside it, same reasoning as ensureDirSync"],
  ['pending_context.ts::commitPendingContext', 'relayInProcess calls it AFTER runHook, to clear a delivered hint, so it is only on this list because static reachability cannot see where in the function the call sits. The path is sessionSidecarPath(sessionId, ...) under tokenGoatHome(): env-derived root, and the payload-derived session id is sanitized to a stem and containment-checked inside that helper before it becomes a path -- the same provenance as session_store.ts::saveSessionState above'],
  ['pending_context.ts::queuePendingContext', 'relayInProcess reaches it AFTER runHook, through session_start_owed.ts::requeueUndeliveredOwedSessionStart, which queues an owed session start the emitted output did not carry; static reachability cannot see where in relayInProcess the call sits. The same sessionSidecarPath(sessionStateKey(event), ...) provenance as pending_context.ts::commitPendingContext above: env-derived root, payload-derived ids sanitized to a stem and containment-checked inside that helper'],
  ['pending_context.ts::readPending', 'the read half of the same pair: it only ever opens the path commitPendingContext and peekPendingContext computed, with that same sanitization'],
  ['call_streak.ts::readState', 'relayInProcess calls applyCallStreak AFTER runHook, the same position as pending_context.ts::commitPendingContext above. The path is sessionSidecarPath(sessionStateKey(event), ...) under tokenGoatHome(): env-derived root, and the payload-derived session and agent ids are sanitized to a stem and containment-checked inside that helper before they become a path'],
  ['call_streak.ts::writeState', 'the write half of the same pair: it only ever writes the path readState was given, with that same sanitization'],
  // allow-cwd: provenance text naming a code path, not a root lookup
  ['config_project.ts::readConfigSource', 'reached through call_streak.ts::trackedLine -> hint_stats.ts::applyHintTracking -> config.ts::loadConfig, after runHook, and through the default config argument of secret_redact.ts::redactSerializedJson; it reads configPath() (env-derived) and projectConfigPath(resolveConfigProjectRoot()), whose root is found from process.cwd(), never from the hook payload'],
  // allow-cwd: provenance text naming a code path, not a root lookup
  ['project.ts::markerExists', 'reached only through config_project.ts::resolveConfigProjectRoot -> project.ts::findProject(process.cwd()) on the same loadConfig path as readConfigSource above: the directories it probes are process.cwd() and its ancestors, never a path from the hook payload'],
  // allow-cwd: provenance text naming a code path, not a root lookup
  ['project.ts::isRepoContainer', 'the same findProject(process.cwd()) walk as markerExists, with the same provenance'],
  ['config_project.ts::configProjectRootFor', 'on the hook path it is reached only through config_project.ts::resolveConfigProjectRoot, which passes the working directory of the process; its existsSync probes are projectConfigPath(root) for each project root found by findProject walking up from that directory, never a path from the hook payload (its other caller, worker.ts, runs in the daemon, outside the relay)'],
  ['db.ts::getDb','reached from relayInProcess via recordStat -> getGlobalDb (Batch S hook-latency timing); the dbPath it existsSync-checks is always dataDir()/dataDirForHome(homeDir) + \'global.db\', never a value from the hook payload'],
  ['db.ts::writeRefusal', 'getDb\'s read-only fallback probe: runs only after allowReadOnlyIndex, which the CLI read commands call and no hook does, and on getDb\'s own dbPath, the same dataDir()-derived global.db as the getDb entry above'],
  ['db.ts::openReadOnlyFallback', 'the same fallback as writeRefusal, with the same gate and the same dbPath; its existsSync only decides which of two open errors to report'],
  ['probe_marker.ts::applyProbeMarker', 'relayInProcess calls it AFTER runHook, on the answer runHook returned, the same position as call_streak.ts::writeState above; it does nothing unless TOKEN_GOAT_PROBE_NONCE is set, and the one file it writes is probeDir() (dataDir() + "probe") joined to that nonce, which must be 16-32 lowercase hex, so no payload value reaches the path'],
  ['stats.ts::recordStatWriteFailure','reached from relayInProcess via recordStat\'s own catch when the global.db write fails; the marker and log paths it stats/writes/appends/reads/atomically rewrites are always dataDir() + \'stats-write-failed.marker\'/\'stats-write-failed.log\', never a value from the hook payload -- same shape as db.ts::getDb above'],
  ['db_write_marks.ts::placeMark', 'reached from relayInProcess only through db.ts::getDb\'s write-mark closure and stats.ts::recordStat\'s catch, and a hook request skips the closure (db.ts leaves marking off while the hook wait limit is on); the one directory it creates and the one file it writes are dir + \'write-marks\' and that joined to this process\'s own pid + \'.json\', where dir is always dataDir(), never a value from the hook payload'],
  ['db_write_marks.ts::removeMark', 'the unlink half of placeMark: it only ever removes the path placeMark returned (own pid under dataDir() + \'write-marks\'), or a dead-pid marker file liveWriteMarks listed out of that same directory'],
  ['db_write_marks.ts::readMark', 'the read half of liveWriteMarks: it only opens a name listed out of dataDir() + \'write-marks\' by that readdirSync, and parses it as {pid, kind, started} data; nothing it reads is turned into a path'],
  ['db_write_marks.ts::liveWriteMarks', 'reached from relayInProcess via recordStat\'s catch -> recordLockHolders when the global.db write is refused as locked; the one directory it lists is dataDir() + \'write-marks\', never a value from the hook payload'],
  ['db_write_marks.ts::appendCapped', 'reached from relayInProcess via recordStat\'s catch -> recordLockHolders when the global.db write is refused as locked; the one file it stats, appends to and reads back to trim is dataDir() + \'lock-holders.log\', never a value from the hook payload -- same shape as stats.ts::recordStatWriteFailure above'],
])

describe('the pre-dispatch call graph is real', () => {
  it('reaches the relay entry point and the code the registry sweep cannot see', () => {
    const closure = preDispatchClosure(loadModules())
    pinnedPopulation({
      what: 'functions reachable from relayInProcess before handler dispatch',
      items: closure.map((v) => v.key),
      // Measured, not believed. This was pinned at 40 against a BELIEVED population of 45; the real one is 112, so the floor could have lost 72 members -- 64% of the closure -- before saying anything. The ceiling is what makes the belief falsifiable: a 45-sized belief implies a ceiling around 55, which goes red at 112 instead of passing silently. Measure both (raise the floor to 9999, read the count out of the failure) whenever the traversal or the shared parser in reachability.ts changes -- widening that parser moves this number. Moved 140 -> 141 when relay.ts, delivery_cap.ts and compact.ts stopped importing detectHarness through the bridges barrel: the call was always made, but a re-export hid it from this traversal, so the single new member is bridges/registry.ts::detectHarness becoming visible rather than new code entering the pre-dispatch path. Moved 141 -> 168 when relayInProcess started importing recordStat (Batch S's hook-latency timing) from stats.ts, which transitively reaches db.ts::getDb and its own dependency graph -- genuinely new code on the pre-dispatch path this time, not a re-export; see db.ts::getDb's EXEMPT entry below for why its one fs touch is not a pre-approval hazard. Moved 176 -> 273 when relayInProcess started passing every pre/post tool answer through call_streak.ts::applyCallStreak, which reaches the Bash command classifiers (hooks_bash_commands.ts, bash_extractors.ts) and hint_stats.ts's ledger; measured on HEAD's src and on the change's src with this file's own traversal. Genuinely new code on the path, run after runHook, and its five new fs touchers are each named in EXEMPT below. Re-pinned at 306 when serializeOutput started calling hook_registry.ts::noticeField for the one-time savings receipt: the single new member, pure, with no fs touch; 273 had drifted to 305 through earlier changes that stayed under the old ceiling. Moved 338 -> 339 when stripUnsafeSuggestions started finding a suggestion's start through hint_suggestion_guard.ts::nextSuggestionStart, so a pandoc, duckdb or rg command is checked too: the single new member, pure, with no fs touch. Moved 339 -> 341 when stripCommandPrefix started calling hooks_bash_commands.ts::stripExportPrefix, so a read behind a plain export statement is matched, and hooks_bash_commands.ts::stripGroupAndExports, the one place the cd-prefix readers and the prefix strip both look past a group and its exports: two new members, each pure (a subshell-group strip and one regex replace), with no fs touch. Moved 341 -> 346 when hooks_read.ts brought in five pure functions from src/read_range_evasion.ts; no new fs/net touchers were added. Moved 346 -> 349 when relayInProcess started reaching session_start_owed.ts::requeueUndeliveredOwedSessionStart (after runHook, to put an undelivered owed session start back on the queue): three new members, session_start_owed.ts::requeueUndeliveredOwedSessionStart (pure), pending_context.ts::queuePendingContext (the one new fs toucher, a writeFileSync, named in EXEMPT below) and pending_context.ts::fitPending (pure, the size cap queuePendingContext applies). Moved 349 -> 350 when connectionWaitBudgets was added to db.ts (s3): the single new member, pure, with no fs touch. Moved 350 -> 351 when util.ts::lockPollMs was added (withFileLock's retry sleep): the single new member, pure, with no fs touch.
      floor: 278,
      // 351 -> 352: the added member is bridges/registry.ts::hasClaudeCodeEnvSignal, a pure env predicate with no fs/net touch, re-pinned with the user's OK on 2026-11-05. 352 -> 353: the added member is session_store.ts::ensureSessionDirectory, which saveSessionState now calls instead of its own existsSync and ensureDirSync; a one-line directory helper, so saveSessionState's EXEMPT entry went stale and is removed. 353 -> 355: the added members are in src/hook_capture.ts, reached from relayInProcess; touchesIn matches only `fs.<name>(`, so its fs.promises.* calls are invisible to this guard, and its path comes from the TOKEN_GOAT_HOOK_CAPTURE env var, never from the payload. 355 -> 361: copilot_mcp_tools.ts::readCopilotMcpTools, reached via hooks_cli.ts::canonicalizeCopilotMcpToolName -> copilot_mcp_names.ts, now calls copilot_host_config.ts (six more functions, measured 361); the reader is sync, so a lazy import cannot keep them off the graph. 374 -> 377: src/db_write_marks.ts, src/db.ts::writeMarkDirFor: lock-holder marks, EXEMPT = gated. 428 -> 430: hook_budget.ts::hookWaitsLimited and ::setHookWaits, the hook wait flag moved out of db.ts; pure reads and sets, no fs or net touch.
      ceiling: 430, // 427 -> 428: shellOfEvent (hooks_bash_commands.ts), which bashCallKind calls to pick the poll look's shell, is the one new member; 421 -> 427: the second-look poll hint in call_streak.ts (pollLook and the helpers it calls, reached through applyCallStreak): regex and path string work, no fs or net touch of its own. 418 -> 421: db.ts::telemetryWritesPaused, db.ts::pauseTelemetryAfterBusy and db.ts::telemetryPausedError, reached from the stats and hint writers; each reads or sets one in-memory timestamp, no fs/net touch. 416 -> 418: hooks_common.ts::adviceOutput and hooks_common.ts::recordHintStat, reached from the hook handlers; the only touch either reaches is loadConfig(), the same loadConfig() call every hook handler already makes (it parses once per file content), so a hook call adds no new kind of touch and no extra file read beyond that one loader; the count rises because the graph now reaches two more functions, not because a touch was added. 415 -> 416: hooks_cli.ts::withShellCallFolder, reached from normalizePayload; pure string work (path.resolve of a named folder), no fs/net touch. 414 -> 415: config_project.ts::configProjectRootFor, which resolveConfigProjectRoot now calls so a nested package reads its repository's .token-goat.toml (a stat walk up from the working directory). MERGE 414: measured live (floor 9999 read 414) in the merged tree. fix/r396 side was 411, fix/ci405 side was 413. fix/ci405 side: 410 -> 413: constants.ts::isInDefaultDataFolder (a pure path comparison), constants.ts::envPlatformDataDir (the env-variable half of platformDataDir, split out so the default-folder test can name it; pure) and constants.ts::mayRaiseDefaultIndex (the one new fs toucher, exempted in the table above; runningPackageRoot moved from db.ts and cli_upgrade.ts to constants.ts and is exempted there), reached through db.ts::linkedWorktreeRaiseRefusal (measured as 413 live). fix/r396 side: 410 -> 411: db_write_marks.ts::keepNewestHalf, the one trim shared by appendCapped, recordStatWriteFailure and rotateWorkerErrorLog (it reads and rewrites the one log path its caller names; no part comes from a payload). 409 -> 410: secret_redact.ts::namesSecretContainer, which redactSerializedJson now calls for a secret key holding JSON text (a key-name test on strings, no fs or net touch). 408 -> 409: session_store.ts::mergeEarlierBookings, which mergeFileEntry calls to merge the saved earlier read bookings by tool-use id; Map and array work only, no fs or net touch (measured as 409 live). 407 -> 408: hooks_cli.ts::withPatchPaths, which copies a patch edit's file paths out of its patch text with string work only (no fs or net touch; measured as 408 live). 405 -> 407: hooks_common.ts::isPolicyDeny (a WeakSet lookup) and hint_suggestion_guard.ts::stripUnsafeOutsideFence (the old body, now behind the fence-aware wrapper), both pure string or set work with no fs or net touch (measured as 407 live). 397 -> 405: eight members from worker_lifecycle.ts::appendWorkerErrorLog, which session_store.ts's redaction-failure path now calls (measured as 405 live); writeWorkerErrorLine, logSize and rotateWorkerErrorLog touch fs and are exempted in the table above, the rest are pure. 397: db.ts::restoreMissingChunkVectors, reached through getDb: one SELECT on the open connection, no fs or net touch of its own (the member was named from the new code, not read out of the closure). 396: one member added by replacing call-argument spreads with util.ts::pushAll in a pre-dispatch path (a loop over its items, no fs or net touch; the member name was not read out of the closure). 395: db.ts::linkedWorktreeRaiseRefusal and db.ts::runningPackageRoot, added by the linked-worktree raise refusal, reached through getDb. 393 (merged tree, measured with the floor at 9999): side A's 391 plus hint_stats.ts::toolUseIdOf and secret_redact.ts::redactEmbeddedJson from fix/r394d, both pure (an event.raw read; a JSON.parse then redactSerializedJson, no fs/net/process touch of their own). fix/r394d's note also names secret_redact.ts::opensSecretContainer; it is not in the measured population.389 -> 391: session_store.ts::mergedTruncatedRepeats and session.ts::sameStatIdentity (now reached from the save merge), both pure (field comparisons, no fs/net touch), EXEMPT unchanged. 388 -> 389: session.ts::mergedWholeReadFlag, reached through the manifest and session_store merges, pure (two field reads, no fs/net touch), EXEMPT unchanged. 387 -> 388: session_store.ts::parseTruncatedRepeats, reached through asFileEntry in loadSessionState, pure (typeof and field checks, no fs/net touch), EXEMPT unchanged. 384 -> 387: isBookingStatus, parseOpenBooking and pickOpenBooking in session_store.ts, pure, no fs/net touch, EXEMPT unchanged. 382 -> 384: two additional helper functions are now reachable on the stats telemetry write path; they add no direct fs/net touch, so EXEMPT is unchanged. Earlier deltas: 361 -> 364 three pure helpers; 364 -> 366 src/bridges/hermes_hooks.ts through hooks_cli.ts::normalizePayload's hermes branch (src/bridges/hermes.ts has no importer); 366 -> 367 after hermes_hooks.ts gained its fourth pure member (hermesCanonicalPayload, isRecord, parseObject and renameKeys, none touches fs/net); 367 -> 374 with src/db_write_marks.ts, ten members from db.ts::getDb's write-mark closure and stats.ts::recordStat's catch (placeMark, removeMark, readMark, liveWriteMarks and appendCapped touch fs and are exempted above; recordLockHolders, pidIsLive, label, isLockContention and withDbWriteMark do not); 377 -> 382 five members from stats.ts::recordStat: stats.ts::queueStatRow, flushStatBatch and writeStatRow, noteStatWriteFailure, and db.ts::withHookDbWaits, none with a direct fs/net call. 385 -> 386: toolUseIdOf (hint_stats.ts), a pure event.raw read with no fs, net, process or native touch. 384 -> 385 (owner ruling 2026-12-25): the added members are two pure helpers in src/secret_redact.ts, opensSecretContainer and redactEmbeddedJson, reached through redactSerializedJson; neither touches fs, net, a process or a native module. 382 -> 384: two additional helper functions are now reachable on the stats telemetry write path; they add no direct fs/net touch, so EXEMPT is unchanged. Earlier deltas: 361 -> 364 three pure helpers; 364 -> 366 src/bridges/hermes_hooks.ts through hooks_cli.ts::normalizePayload's hermes branch (src/bridges/hermes.ts has no importer); 366 -> 367 after hermes_hooks.ts gained its fourth pure member (hermesCanonicalPayload, isRecord, parseObject and renameKeys, none touches fs/net); 367 -> 374 with src/db_write_marks.ts, ten members from db.ts::getDb's write-mark closure and stats.ts::recordStat's catch (placeMark, removeMark, readMark, liveWriteMarks and appendCapped touch fs and are exempted above; recordLockHolders, pidIsLive, label, isLockContention and withDbWriteMark do not); 377 -> 382 five members from stats.ts::recordStat: stats.ts::queueStatRow, flushStatBatch and writeStatRow, noteStatWriteFailure, and db.ts::withHookDbWaits, none with a direct fs/net call.
      mustInclude: ['relay.ts::relayInProcess', 'relay.ts::buildEvent', 'vscode_duplicate.ts::shouldSuppressDuplicateVscodeHook', 'vscode_duplicate.ts::userScopeCopyIsRedundant'],
    })
  })

  it('finds fs/net touches in it, so the classification below is not vacuous', () => {
    const touching = preDispatchClosure(loadModules()).filter((v) => v.touches.length > 0)
    pinnedPopulation({
      what: 'pre-dispatch functions that touch fs or net',
      items: touching.map((v) => v.key),
      floor: 23, // measured the same way: 26 live, 24 before withFileLock's staleness check and steal moved into their own functions, 16 before call_streak.ts added its sidecar read and write and the loadConfig path's three
      ceiling: 40, // 39 -> 40: config_project.ts::configProjectRootFor probes for .token-goat.toml up from the working directory. 38 -> 39: vscode_duplicate.ts::userScopeCopyIsRedundant now reads the project hooks file itself (bounded, after the vscodePathAllowed gate) to see that it still names the shim. 35 -> 38: worker_lifecycle.ts::writeWorkerErrorLine, logSize and rotateWorkerErrorLog, reached from session_store.ts's redaction-failure log and exempted in the table above. 33 -> 35: db.ts::linkedWorktreeRaiseRefusal and db.ts::runningPackageRoot, both touch fs and are exempted in the table above. 29 -> 33: measured with src/db_write_marks.ts, whose placeMark, removeMark, readMark, liveWriteMarks and appendCapped touch fs and are exempted in the table above (28 live before them)
      mustInclude: ['vscode_duplicate.ts::alreadyClaimed', 'bridges/copilot_hooks_owners.ts::readCopilotHooksOwners', 'constants.ts::ensureDataDirPrivate'],
    })
  })
})

describe('every pre-dispatch fs/net touch is gated or named', () => {
  it('has no unclassified toucher', () => {
    expect(
      unclassifiedTouchers(),
      'These run BEFORE VS Code asks the user to approve the tool call, and the registry sweep in ' +
        'tests/vscode_pre_handler_path_gate.test.ts cannot see them. Route the path through ' +
        'preToolPathDeclined (or reject a UNC/device root outright), or add the function to EXEMPT ' +
        'in this file with the reason its path cannot come from the payload.',
    ).toEqual([])
  })

  it('names no exemption that has stopped touching anything', () => {
    // A stale exemption is the other half of the false-exemption failure: it reads as a live decision about code that no longer exists, and it hides the next real one behind it.
    const touchers = new Set(preDispatchClosure(loadModules()).filter((v) => v.touches.length > 0).map((v) => v.key))
    expect([...EXEMPT.keys()].filter((k) => !touchers.has(k))).toEqual([])
  })
})
