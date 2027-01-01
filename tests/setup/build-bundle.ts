import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { TestProject } from 'vitest/node'

import { BUNDLE_OUTPUTS } from '../../scripts/build-options.mjs'
import { readBundleStamp, sourceDigest } from '../../scripts/source-digest.mjs'
import { commandLineOf, isResidentOfInstall, queryProcessCommandLine, terminateProcessTree } from '../../src/resident_process.js'

import { readScopeSources, testsOutsideParser } from './regex-preload-scope.js'

declare module 'vitest' {
  export interface ProvidedContext {
    outsideParserTests: string[]
  }
}

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Whether dist/ has to be rebuilt before the suite spawns it. The build records a digest of the sources it read (scripts/source-digest.mjs), and a bundle counts as fresh only when that digest matches the sources now. This compared mtimes until a mutation run restored a source file with `mv` from a backup: the file got back its older timestamp, the bundle built from the mutant in between looked newer than every source, and the next run tested the mutant, not the code on disk. tests/build_bundle_freshness.test.ts holds that case. */
export function shouldBuildBundle(root: string = ROOT): boolean {
  if (process.env['TOKEN_GOAT_TEST_FORCE_BUNDLE_BUILD'] === '1') return true

  if (BUNDLE_OUTPUTS.some((name) => !fs.existsSync(path.join(root, 'dist', name)))) return true

  return readBundleStamp(root) !== sourceDigest(root)
}

// vitest globalSetup: ensure the shipping bundle (dist/token-goat.mjs) is available and fresh before any test file runs. The e2e and CLI smoke tests spawn this prebuilt artifact, so without this each of them rebuilt it in its own beforeAll - six redundant esbuild runs that also raced on the same output path. One freshness-gated build here replaces all of them. Note: in watch mode this runs once at startup and not on source edits, so a bundle-spawning test will see stale dist until the watcher is restarted.
export default function setup(project: TestProject): (() => void) | void {
  provideOutsideParserTests(project)
  try {
    os.setPriority(os.constants.priority.PRIORITY_LOW)
  } catch {
    // best-effort
  }
  // A nested `vitest run` spawned from inside a test (retry_visibility_reporter.test.ts) inherits this config and so would rebuild the bundle while the outer run's workers are reading and spawning it. On Windows that contention makes esbuild fail outright, failing the nested run for a reason unrelated to what it tests. Such a run sets this and skips the build: it never touches the bundle, so it has nothing to build.
  if (process.env['TOKEN_GOAT_TEST_SKIP_BUNDLE_BUILD'] !== '1' && shouldBuildBundle()) {
    execFileSync(process.execPath, ['esbuild.config.mjs'], { cwd: ROOT, stdio: 'ignore' })
  }
  pinRustHomes()
  buildNativeOnce()
  // After createRunRoot(): the cache lives in this run's root, so teardown and the stale sweep remove it.
  const teardown = createRunRoot()
  removeLegacyCompileCache(LEGACY_COMPILE_CACHE, process.env['NODE_COMPILE_CACHE'])
  const restoreCompileCache = applyCompileCacheEnv()
  provideInstalledEntry()
  return () => {
    restoreCompileCache()
    if (teardown) teardown()
  }
}

// A copy of dist outside any checkout, so a test's install bakes an entry the checkout guard accepts.
function provideInstalledEntry(): void {
  const runRoot = process.env['TG_TEST_RUN_ROOT']
  if (process.env['TG_TEST_ENTRY'] !== undefined || runRoot === undefined) return
  try {
    const dist = path.join(runRoot, 'installed', 'node_modules', 'token-goat', 'dist')
    fs.cpSync(path.join(ROOT, 'dist'), dist, { recursive: true })
    process.env['TG_TEST_ENTRY'] = path.join(dist, 'token-goat.mjs')
  } catch {
    // best-effort: without a copy a worker keeps the pool's own argv[1], as before
  }
}

// rustup and cargo find the toolchain and the crate cache through HOME unless RUSTUP_HOME and CARGO_HOME say otherwise, and isolate-home points every worker's HOME at a temp directory, so a cargo run from a test file (the conformance suite's `cargo test`) installed the pinned toolchain and fetched every crate again, into a directory deleted with the run. Pinned here, before any worker forks, to the homes this user's rustup actually uses; an outer setting wins.
function pinRustHomes(): void {
  for (const [name, dir] of [['RUSTUP_HOME', '.rustup'], ['CARGO_HOME', '.cargo']] as const) {
    const home = path.join(os.homedir(), dir)
    if (process.env[name] === undefined && fs.existsSync(home)) process.env[name] = home
  }
  const cargoExe = process.platform === 'win32' ? 'cargo.exe' : 'cargo'
  const cargoBin = path.join(process.env['CARGO_HOME'] ?? path.join(os.homedir(), '.cargo'), 'bin')
  if (fs.existsSync(path.join(cargoBin, cargoExe))) {
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    const current = process.env[pathKey] ?? ''
    if (!current.split(path.delimiter).some((d) => d.toLowerCase() === cargoBin.toLowerCase())) {
      process.env[pathKey] = current === '' ? cargoBin : `${cargoBin}${path.delimiter}${current}`
    }
  }
}

// Built here, once, under the real home, rather than by each test file that runs it. Per file, the builds replaced dist/native while other files were running that binary (EPERM on the rename, failing a whole file), and each ran under isolate-home's temp HOME, where rustup finds no toolchain and cargo no crate cache: every build downloaded both again. The outcome crosses to the workers through the environment, as TG_TEST_RUN_ROOT does; a failed build is recorded rather than thrown, so a machine without Rust fails the native test files (tests/helpers/native_bin.ts) and nothing else. A nested run inherits the outer run's outcome and builds nothing.
function buildNativeOnce(): void {
  if (process.env['TG_TEST_NATIVE_BIN'] !== undefined || process.env['TG_TEST_NATIVE_BUILD_ERROR'] !== undefined) return
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-native.mjs')], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const bin = r.status === 0 ? (r.stdout.trim().split(/\r?\n/).pop() ?? '') : ''
  if (bin !== '') process.env['TG_TEST_NATIVE_BIN'] = bin
  else process.env['TG_TEST_NATIVE_BUILD_ERROR'] = `scripts/build-native.mjs failed (exit ${String(r.status)}); the native test files need the Rust toolchain pinned in native/tg-hook/rust-toolchain.toml.\n${(r.stderr ?? '').slice(-8000)}${r.error?.message ?? ''}`
}

// isolate-home.ts creates two temp directories per test file and removes them from a process.on("exit") handler. Vitest kills its workers rather than letting them exit, so that handler almost never runs and both directories survive the run: 431 files x 2 x every run since the setup was written left 478,005 tg-test-data-* and 468,096 tg-test-home-* directories in this machine's %TEMP% (67% of all 1,407,592 entries in it). Parenting them under one per-run root fixes that at the source, because globalSetup teardown runs in the main vitest process, which does exit normally -- one directory per run to clean up instead of 862 to abandon. The teardown below only runs when the main vitest process exits normally, so every interrupted run (Ctrl-C, a killed agent, a crash) abandons its root: measured 65 abandoned tg-run-* roots totalling 127 MB, all under two days old, 55 of them from a single day. sweepStaleRunRoots() reclaims them on the next run. Age gate for an abandoned run root. The root's own mtime is the liveness signal: isolate-home creates a tg-test-data-*/tg-test-home-* pair directly inside it for every test file, so a live run bumps it continuously. 6h against a ~110s full suite is ~200x headroom, and it also clears the one false-positive shape a tighter gate would hit: a `vitest` watcher left open and idle, whose root goes untouched between saves.
const STALE_RUN_ROOT_MS = 6 * 60 * 60 * 1000

// A detached `--worker-daemon` started by a test lives in a data dir under a run root, and on Windows it holds global.db there, so the rmSync below leaves the folder behind and the daemon runs on. Each daemon names itself in queue/drain-heartbeat; stop exactly the pids named by a heartbeat that is still being refreshed (a stale one may name a pid that something else has since reused) and nothing else.
const DAEMON_HEARTBEAT_FRESH_MS = 60_000
export const DAEMON_SEARCH_DEPTH = 6

function heartbeatFiles(dir: string, depth: number, found: string[]): void {
  if (depth > DAEMON_SEARCH_DEPTH) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.name === 'queue') {
      const beat = path.join(full, 'drain-heartbeat')
      if (fs.existsSync(beat)) found.push(beat)
      continue
    }
    heartbeatFiles(full, depth + 1, found)
  }
}

// The launcher every daemon this checkout's tests start runs: src/worker_lifecycle.ts::startDetachedWorker spawns `node <daemonEntryScript()> --worker-daemon`, and daemonEntryScript() is dist/token-goat.mjs for a built checkout.
const DAEMON_LAUNCHER = path.join(ROOT, 'dist', 'token-goat.mjs')

// The daemon's command line carries daemonEntryScript(), which is realpath'd, so a checkout reached through a junction, symlink, subst or 8.3 path spells its launcher differently here: both spellings are accepted.
function launcherSpellings(entryScript: string): string[] {
  try {
    return [entryScript, fs.realpathSync.native(entryScript)]
  } catch {
    return [entryScript]
  }
}

// EPERM means the process exists and belongs to someone else.
function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// A pid in a heartbeat is a claim, not proof: the OS reuses pids, and on Windows SIGKILL is TerminateProcess, so an unchecked kill ends whatever process holds the number now, a vitest worker included. The pid is ended, with its children, only when its command line, read right now, is `node <entryScript> --worker-daemon` (the project rule: match by command line and launcher path, never by name). A line that does not match leaves the process and the heartbeat alone and is logged; a pid that has already exited has no line and is skipped quietly.
export function killDaemonsUnder(root: string, entryScript: string = DAEMON_LAUNCHER): void {
  const beats: string[] = []
  heartbeatFiles(root, 0, beats)
  const launchers = launcherSpellings(entryScript)
  for (const beat of beats) {
    try {
      if (Date.now() - fs.statSync(beat).mtimeMs > DAEMON_HEARTBEAT_FRESH_MS) continue
      const pid = parseInt(fs.readFileSync(beat, 'utf8').trim(), 10)
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue
      const commandLine = commandLineOf(queryProcessCommandLine(pid))
      if (commandLine === null || !launchers.some((launcher) => isResidentOfInstall(commandLine, launcher, ['worker']))) {
        if (commandLine !== null || pidExists(pid)) process.stderr.write(`[build-bundle] not killing pid ${String(pid)} named by ${beat}: ${commandLine === null ? 'its command line cannot be read' : 'its command line is not a worker daemon of this checkout'}\n`)
        continue
      }
      if (!terminateProcessTree(pid, true)) process.stderr.write(`[build-bundle] could not kill worker daemon pid ${String(pid)} named by ${beat}: the kill request failed\n`)
    } catch {
      // best-effort: already gone, not ours to signal, or unreadable
    }
  }
}

// Removes abandoned `tg-run-` roots, never the legacy cache folder; failures are skipped, never fatal.
export function sweepStaleRunRoots(dir: string = os.tmpdir(), prefixes: readonly string[] = ['tg-run-']): void {
  try {
    const cutoff = Date.now() - STALE_RUN_ROOT_MS
    for (const entry of fs.readdirSync(dir)) {
      if (!prefixes.some((prefix) => entry.startsWith(prefix))) continue
      const full = path.join(dir, entry)
      try {
        const st = fs.statSync(full)
        if (!st.isDirectory() || st.mtimeMs >= cutoff) continue
        killDaemonsUnder(full)
        fs.rmSync(full, { recursive: true, force: true, maxRetries: 1 })
      } catch {
        // best-effort: skip this root
      }
    }
  } catch {
    // best-effort: nothing swept
  }
}

// tests/helpers/temp-config.ts::indexableDir() puts fixtures the dirty queue must accept under the repo's .tmp/, since the queue refuses anything under the OS temp dir, so the %TEMP% run root above cannot hold them. They leaked the same way for the same reason: a tg-test-cfg-* root per test file, removed only by an exit handler killed workers never run, 42 of them in this checkout with their files intact. The repo's .tmp/ gets its own per-run root, which the teardown removes and the sweep reclaims, the sweep also taking tg-test-cfg-* roots from runs before this existed.
export const INDEXABLE_TMP = path.join(ROOT, '.tmp')

export function createRunRoot(): (() => void) | void {
  // A nested `vitest run` inherits this config; it must reuse the outer run's root rather than create and then delete its own out from under the workers still using it.
  if (process.env['TG_TEST_RUN_ROOT']) return
  sweepStaleRunRoots()
  sweepStaleRunRoots(INDEXABLE_TMP, ['tg-run-', 'tg-test-cfg-'])
  const created: string[] = []
  for (const [name, base] of [['TG_TEST_RUN_ROOT', os.tmpdir()], ['TG_TEST_INDEXABLE_ROOT', INDEXABLE_TMP]] as const) {
    try {
      fs.mkdirSync(base, { recursive: true })
      const root = fs.mkdtempSync(path.join(base, 'tg-run-'))
      process.env[name] = root
      created.push(root)
    } catch {
      // best-effort: without a root, isolate-home and temp-config fall back to their own directories as before
    }
  }
  return () => {
    for (const root of created) {
      killDaemonsUnder(root)
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        // best-effort
      }
    }
  }
}

// Compile cache in the run root: ~11% off a bare start, ~1.7% end to end; free and never negative.
type CompileCacheKey = 'NODE_COMPILE_CACHE' | 'NODE_DISABLE_COMPILE_CACHE'
const COMPILE_CACHE_KEYS: readonly CompileCacheKey[] = ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE']
// Fixed folder earlier runs wrote to; removed once, never when an outer cache setting overlaps it.
const LEGACY_COMPILE_CACHE = path.join(os.tmpdir(), 'tg-test-v8-compile-cache')

// Pure: the outer cache folder is never written to, so only the outer disable flag changes the result.
export function compileCacheEnv(
  outer: Partial<Record<CompileCacheKey, string>>,
  runRoot: string | undefined,
): Partial<Record<CompileCacheKey, string>> {
  if (outer.NODE_DISABLE_COMPILE_CACHE === '1') return {}
  if (!runRoot) return { NODE_DISABLE_COMPILE_CACHE: '1' }
  return { NODE_COMPILE_CACHE: path.join(runRoot, 'node-compile-cache') }
}

// Sets the compile cache env for this run; the returned restore puts the outer values back.
function applyCompileCacheEnv(): () => void {
  const outer: Partial<Record<CompileCacheKey, string>> = {}
  for (const key of COMPILE_CACHE_KEYS) {
    const value = process.env[key]
    if (value !== undefined) outer[key] = value
  }
  for (const [key, value] of Object.entries(compileCacheEnv(outer, process.env['TG_TEST_RUN_ROOT']))) {
    process.env[key] = value
  }
  return () => {
    for (const key of COMPILE_CACHE_KEYS) {
      const value = outer[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

// Removes the legacy fixed folder unless the outer cache setting names it, sits inside it, or holds it.
export function removeLegacyCompileCache(dir: string, outerCache: string | undefined): void {
  if (outerCache && overlaps(dir, outerCache)) return
  try {
    if (!fs.lstatSync(dir).isDirectory()) return
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // best-effort: a folder that is missing or held by another process is left alone
  }
}

// True when one path is the other or contains it.
function overlaps(a: string, b: string): boolean {
  return [path.relative(a, b), path.relative(b, a)].some(
    (rel) => rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)),
  )
}

// The test files that never reach src/parser.ts, worked out once here for the whole run. tests/setup/load-regex-extractors.ts used to compile about seventy adapter modules in every one of the fork-per-file workers; under a busy machine that import alone ran into the 60 s hookTimeout. A scan that fails provides nothing, and a file then loads the adapters as before.
function provideOutsideParserTests(project: TestProject): void {
  try {
    project.provide('outsideParserTests', testsOutsideParser(readScopeSources(ROOT)))
  } catch {
    // best-effort: no list means every file loads the adapters
  }
}
