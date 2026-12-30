/** Package-wide constants: version re-export, data-directory resolution, and the canonical TOKEN_GOAT_* environment-variable names. Ports the data-dir logic from `paths.py::_default_data_dir` and the env-key `Final[str]` constants from `config.py`. Imports only from other Layer 1 leaf modules (version.ts), never from anything above. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { VERSION } from './version.js'

export { VERSION }

/** Validate an env-var directory value before using it as a data-dir base. Accepts only non-empty absolute paths so a crafted env var (`LOCALAPPDATA=../../etc`) cannot redirect the data directory. Returns the trimmed path on success, or undefined to signal the home-based fallback. Surrounding whitespace is stripped before both checks and from the returned value; that is deliberate and long-standing (unchanged since v2.9.10), so a value a shell profile indented does not silently fall back. `path.isAbsolute` ALONE is not the absoluteness this needs on win32, and the gap is the same cwd-dependence class the rest of this validation exists to close. `path.isAbsolute('/tmp/tg')` is TRUE on win32 -- a leading separator with no drive is "absolute" there in the rooted-but-drive-relative sense -- and `path.resolve` then completes it against the CURRENT DRIVE, so `TOKEN_GOAT_HOME=/tmp/tg` yields `C:\tmp\tg` from one drive and `D:\tmp\tg` from another. Measured on win32: `/tmp/tg` and `\tmp\tg` both report isAbsolute=true with `path.parse().root` of `/` and `\` respectively, while a genuinely anchored value parses to a `C:\`-shaped or `//server/share/`-shaped root. So the win32 clause tests the ROOT's shape, not merely that one exists: a bare-separator root is rejected. (Testing `path.parse(x).root !== ''` would NOT close this -- `/tmp/tg` has a non-empty root of `/`.) */
function safeEnvDir(value: string): string | undefined {
  const stripped = value.trim()
  if (stripped === '') return undefined
  if (!path.isAbsolute(stripped)) return undefined
  if (process.platform === 'win32') {
    const root = path.parse(stripped).root
    if (root === '' || root === '\\' || root === '/') return undefined
  }
  return stripped
}

/** Compute the platform-appropriate data directory purely from a given home directory, ignoring the current process's real env-var overrides. This is the structural, home-relative equivalent of what `LOCALAPPDATA` / `XDG_DATA_HOME` normally resolve to on a real install: - Windows:   <home>\AppData\Local\dfk-helper\token-goat - macOS:     <home>/Library/Application Support/token-goat - Linux/BSD: <home>/.local/share/token-goat Deliberately does not consult `process.env` — callers that need the data dir for an arbitrary *other* home directory (e.g. `stats --home-dir`) must get a path derived only from that home, not from the current process's own ambient LOCALAPPDATA/XDG_DATA_HOME (which belong to the real caller's home and would otherwise silently override/ignore the requested one). Exported so callers can reuse this exact platform branching instead of duplicating it and drifting out of sync. */
export function dataDirForHome(homeDir: string): string {
  const platform = process.platform
  if (platform === 'win32') {
    return path.join(homeDir, 'AppData', 'Local', 'dfk-helper', 'token-goat')
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'token-goat')
  }
  return path.join(homeDir, '.local', 'share', 'token-goat')
}

/** dataDirForHome(os.homedir()) is the correct real-machine fallback when no platform env var override is present -- but tests/setup/isolate-home.ts unconditionally pins LOCALAPPDATA/ XDG_DATA_HOME for every Vitest worker specifically so this fallback is never reached in tests. Reaching it there means some test (directly, or via a spawned child process whose env was rebuilt without inheriting the override) cleared the isolation var without supplying its own -- and is about to read/write the developer's real global.db/config.toml. Confirmed this happened in practice: production config.toml was found holding `large_file_skip_kb = 1` and `skip_dirs = ["a"]`, unmistakable test-fixture values, which silently broke real indexing (any source file over 1 KB became skip-eligible). Fail loudly instead of corrupting real data. VITEST_ALLOW_REAL_DATA_DIR opts a test out deliberately when it has already substituted a synthetic home (e.g. tests/constants.test.ts's own home-fallback-formula regression test, which mocks os.homedir() rather than touching the real one). */
function homeFallbackOrGuard(): string {
  const inVitest = process.env['VITEST_WORKER_ID'] !== undefined || process.env['VITEST'] === 'true'
  if (inVitest && process.env['VITEST_ALLOW_REAL_DATA_DIR'] !== '1') {
    throw new Error(
      'token-goat: refusing to resolve DATA_DIR against the real home directory inside a ' +
        'Vitest worker (LOCALAPPDATA/XDG_DATA_HOME is unset). This would read or write the ' +
        "developer's real global.db/config.toml. Set LOCALAPPDATA/XDG_DATA_HOME explicitly for " +
        'this process, or VITEST_ALLOW_REAL_DATA_DIR=1 if this is an intentional mocked-home test.',
    )
  }
  return dataDirForHome(os.homedir())
}

/** Compute the platform-appropriate data directory for the *current* process. On Linux, a /dev/shm working directory selects ephemeral storage unless a data-dir override already targets /dev/shm; otherwise `TOKEN_GOAT_DATA_DIR` takes precedence before the platform-specific environment override or home-based default. */
function isUnderDevShm(value: string): boolean {
  const resolved = path.resolve(value)
  return resolved === '/dev/shm' || resolved.startsWith('/dev/shm/')
}

function devShmCwdDataDir(): string | undefined {
  if (process.platform !== 'linux') return undefined

  const explicit = process.env['TOKEN_GOAT_DATA_DIR']?.trim()
  const xdg = safeEnvDir(process.env['XDG_DATA_HOME'] ?? '')
  if ((explicit && isUnderDevShm(explicit)) || (xdg && isUnderDevShm(xdg))) return undefined

  let cwd: string
  try {
    cwd = fs.realpathSync(process.cwd())
  } catch {
    // A deleted working directory makes process.cwd() throw too, so this runs at import with no cwd to fall back on.
    return undefined
  }
  if (!isUnderDevShm(cwd)) return undefined

  const dir = devShmEphemeralDir()
  return devShmDirUsable(dir) ? dir : undefined
}

export function devShmEphemeralDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  return path.join('/dev/shm', `token-goat-ephemeral-${uid}`)
}

type DevShmStat = { isDirectory: () => boolean; isSymbolicLink: () => boolean; mode: number; uid: number }

/** Absent, or a real directory this user owns with no group or other write bit; decided from lstat alone. */
// limit: a link made after this check is not seen; revisit-when: ensureDataDirPrivate re-checks after mkdir
export function devShmDirUsable(
  dir: string,
  lstat: (p: string) => DevShmStat = fs.lstatSync,
  ownUid: number | undefined = process.getuid?.(),
): boolean {
  let st: DevShmStat
  try {
    st = lstat(dir)
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'ENOENT'
  }
  return st.isDirectory() && !st.isSymbolicLink() && st.uid === ownUid && (st.mode & 0o022) === 0
}

function defaultDataDir(): string {
  return devShmCwdDataDir() ?? platformDataDir()
}

function platformDataDir(): string {
  const explicit = process.env['TOKEN_GOAT_DATA_DIR']?.trim()
  if (explicit) {
    return path.resolve(explicit)
  }
  return envPlatformDataDir() ?? homeFallbackOrGuard()
}

/** The data folder the platform's own variable names (LOCALAPPDATA on Windows, XDG_DATA_HOME elsewhere), or undefined when that variable is unset or unusable. TOKEN_GOAT_DATA_DIR is not consulted. */
function envPlatformDataDir(): string | undefined {
  const platform = process.platform
  if (platform === 'win32') {
    const raw = process.env['LOCALAPPDATA'] ?? ''
    const base = raw ? safeEnvDir(raw) : undefined
    return base === undefined ? undefined : path.join(base, 'dfk-helper', 'token-goat')
  }
  if (platform === 'darwin') {
    // macOS has no native LOCALAPPDATA/XDG_DATA_HOME equivalent, but tests/setup/isolate-home.ts unconditionally pins XDG_DATA_HOME for every platform (defense in depth) specifically so an isolated override is available here too -- without this check, darwin skipped straight to homeFallbackOrGuard(), which throws unconditionally inside any Vitest worker regardless of whether the override was set, so every test touching dataDir() failed on macOS CI (first darwin CI run, all local runs and win32/linux CI had been green because their branches check their own env var first). A real Mac essentially never sets XDG_DATA_HOME, so this mirrors the win32/ linux override pattern with no observed change to real-machine behavior.
    const raw = process.env['XDG_DATA_HOME'] ?? ''
    const base = raw ? safeEnvDir(raw) : undefined
    return base === undefined ? undefined : path.join(base, 'token-goat')
  }
  // Linux / BSD / WSL — honour XDG_DATA_HOME.
  const xdg = process.env['XDG_DATA_HOME'] ?? ''
  const base = xdg ? safeEnvDir(xdg) : undefined
  return base === undefined ? undefined : path.join(base, 'token-goat')
}

/** Whether `file` is, or lies in, a folder that is a default data folder for this process: the one derived from the home folder, or the one the platform variable names. A folder named only by TOKEN_GOAT_DATA_DIR and equal to neither is not. Pure: no file access, so a caller that finds the index current pays nothing. Case is folded on Windows. */
export function isInDefaultDataFolder(file: string): boolean {
  const fold = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
  const target = fold(file)
  const defaults = [dataDirForHome(os.homedir()), envPlatformDataDir()]
  return defaults.some((dir) => {
    if (dir === undefined) return false
    const relative = path.relative(fold(dir), target)
    return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..'
  })
}

/** The root of the token-goat package this code is running from: the bundle's `dist/` parent once installed, the repository root under the test runner. Symlinks are resolved first, so a global install made with a link resolves to the checkout it points at. Null when no package.json named token-goat sits above the module (a bundle copied into a plain folder). */
export function runningPackageRoot(moduleUrl: string = import.meta.url): string | null {
  let dir: string
  try {
    dir = fs.realpathSync(path.dirname(fileURLToPath(moduleUrl)))
  } catch {
    return null
  }
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: unknown }
      if (pkg.name === 'token-goat') return dir
    } catch {
      // no package.json here, or not JSON: keep walking up
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** Whether the build at `root` may raise an existing index in a default data folder: an installed package (under a node_modules folder) or a clone whose `.git` is a folder. A linked worktree (`.git` is a file), a bundle copied out of a package (null root) and anything else may not, since the installed release refuses an index newer than its own schema. */
export function mayRaiseDefaultIndex(root: string | null): boolean {
  if (root === null) return false
  if (root.split(/[\\/]/).some((part) => part.toLowerCase() === 'node_modules')) return true
  return fs.statSync(path.join(root, '.git'), { throwIfNoEntry: false })?.isDirectory() === true
}

/** Whether this running build must leave the default data folder `dir` alone: `dir` is a default folder and the build may not raise the default index. A hook server or worker started from such a build would run the wrong code on the user's real data. */
export function buildMustAvoidDefaultFolder(dir: string, root?: string | null): boolean {
  if (!isInDefaultDataFolder(dir)) return false
  if (root !== undefined) return !mayRaiseDefaultIndex(root)
  // The running build cannot change while the process lives, so the package.json walk and the `.git` stat are paid once, not on every hook call.
  runningBuildMayRaise ??= mayRaiseDefaultIndex(runningPackageRoot())
  return !runningBuildMayRaise
}

let runningBuildMayRaise: boolean | undefined

// Computed once at module load: the data directory never changes within a process lifetime, so caching avoids repeated env reads on the hot hook path.
let DATA_DIR: string = defaultDataDir()

/** token-goat data directory (cached for the process lifetime). */
export function dataDir(): string {
  return DATA_DIR
}

/** Test-only: force the next {@link dataDir}/{@link globalDbPath}/{@link configPath} call to re-resolve from the *current* LOCALAPPDATA/XDG_DATA_HOME/HOME env vars, instead of the value cached at whichever moment this module was first imported. DATA_DIR's module-load-time caching (see the comment above) is correct and desirable for the real hot hook path -- the data dir genuinely never changes within one real process's lifetime -- but it silently defeats per-test isolation in the test suite: `tests/setup/isolate-home.ts` pins LOCALAPPDATA/XDG_DATA_HOME once per Vitest *worker* (a forked process reused across many test files), so DATA_DIR is the SAME real directory for every test file that lands on that worker, unlike TOKEN_GOAT_HOME (read live from `process.env` on every call, so a test file's own `beforeEach` override already takes effect immediately with no extra step). A test file that writes real fixture files into `dataDir()`-derived paths (e.g. webCacheDir() in webfetch.ts) can therefore collide with -- or be collided into by -- a completely unrelated test file sharing the same worker, exactly like `TOKEN_GOAT_HOME`'s per-test override already prevents. A test file that needs that same guarantee for LOCALAPPDATA/XDG_DATA_HOME-derived paths must set a fresh per-test override AND call this function so the cached DATA_DIR picks it up -- mirroring the pattern this file's own `tests/constants.test.ts` already documents (see its "cross-pollute unrelated later test files... cache_session_commands.test.ts failing an unrelated assertion" regression comment) as a live, previously-hit failure mode of this exact caching. Deliberately NOT `vi.resetModules()` + re-import -- that same test comment documents `vi.resetModules()` on this module as itself causing permanent cross-file pollution when done in-process; mutating the cached binding directly avoids the module registry entirely. */
/** Make the ephemeral index folder `dir` owner-only and say whether it is now one this user owns. An absent folder is created 0700 and an own folder with group or other bits has them cleared, so the database and its side files cannot be reached through it. Another user can place a link or a folder at `dir` between the first check and the create, so lstat is read again afterwards and a link, a non-folder, a folder of another user or one still open to group or other makes this return false. A folder that fails the first check is never touched. */
export function ensureEphemeralDirPrivate(
  dir: string,
  ownUid: number | undefined = process.getuid?.(),
): boolean {
  if (!devShmDirUsable(dir, fs.lstatSync, ownUid)) return false
  try {
    if (!ensureDataDirPrivate(dir)) return false
    const st = fs.lstatSync(dir)
    return st.isDirectory() && !st.isSymbolicLink() && st.uid === ownUid && (st.mode & 0o077) === 0
  } catch {
    return false
  }
}

/** Whether {@link ensureDataDirPrivate} has already run in this process. The data root's mode does not change underneath us, so one syscall per process is enough. */
let dataDirHardened = false

/** Create the data root, owner-only, before anything writes a child into it. Everything token-goat caches lands under this directory: bash output, fetched pages, MCP results, session state, and the SQLite index of the project's source. Created with a plain recursive mkdir it took the process umask, which on a stock Linux box means mode 755 -- so on a shared host every other local user could list and read another user's cached work. The individual JSON blobs are written 0600 by `atomicWriteText`, but the SQLite databases are created by the driver at its own default, and the file *names* alone leak which commands ran and which URLs were fetched. Hardening the root rather than each of the ~20 places that create a child is deliberate and strictly stronger: traversal into a 0700 directory is refused for everyone but the owner, so a child's own mode stops mattering. Existing installs are fixed too, not just fresh ones -- an already-created 755 root is chmodded down on the next run. No-op on Windows, where Node ignores POSIX modes and the directory inherits the parent ACL. */
export function ensureDataDirPrivate(dir: string = DATA_DIR): boolean {
  const own = dir === DATA_DIR
  if (own && dataDirHardened) return true
  try {
    // Two steps, not one recursive call with a mode: `mode` applies to every level the call creates, and the parents here are shared XDG/AppData directories owned by the user rather than by token-goat -- a recursive create tightened `~/.local` and `~/.local/share` to 0700 as collateral, which is not ours to change. The parents get the umask default; only the token-goat directory itself is made owner-only.
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      // `mode` only applies to directories this call actually creates, so an install that predates this hardening keeps its old permissive mode until it is chmodded explicitly.
      const current = fs.statSync(dir).mode & 0o777
      // Clear group/other and nothing else: a fixed 0o700 would give the owner back a write permission a read-only data directory had taken away.
      if ((current & 0o077) !== 0) fs.chmodSync(dir, current & 0o700)
    }
    // Memoized only once the work above actually completed. Set BEFORE the try, a single transient EACCES/EBUSY marked the root hardened for the rest of the process -- which in the long-lived worker is the whole session, so every later write went into a directory left at the umask default with nothing ever retrying.
    if (own) dataDirHardened = true
    return true
  } catch {
    // Best-effort: a read-only or otherwise unwritable home must not break every command. The caller's own mkdir runs next and reports the real failure with its own context. The next call retries, because the memo above was not reached.
    return false
  }
}

/** Root for token-goat cross-process state: `~/.token-goat`, or `TOKEN_GOAT_HOME` when set. Resolved lazily on every call so an env override or a spy takes effect. Lives here rather than beside its first user (`disk_cache.ts`, which re-exports it) so that {@link ensureDirSync}'s hardening can see BOTH storage roots without importing back through the module that imports it. */
export function tokenGoatHome(): string {
  // Through the same validator LOCALAPPDATA/XDG_DATA_HOME get in defaultDataDir(), not a bare empty-string check. A RELATIVE value used to be returned verbatim, and since ensureDirSync dispatches hardening on isUnderRoot(dir, tokenGoatHome()), a relative root silently turned the 0700 hardening off for a storage tree resolved against the cwd -- and a VS Code hook's cwd is the workspace folder, so session snapshots of every file the model read would have landed inside an untrusted clone at the umask default. Falling back to the default root on a value this function cannot honour is the closed direction.
  const override = safeEnvDir(process.env['TOKEN_GOAT_HOME'] ?? '')
  if (override !== undefined) return override
  return path.join(os.homedir(), '.token-goat')
}

/** Home roots already hardened in this process, keyed by resolved path. A Set rather than the boolean {@link dataDirHardened} uses, because `TOKEN_GOAT_HOME` is read live on every call: a single flag would skip the work after the first root and leave a second one at the umask default. */
const hardenedHomes = new Set<string>()

/** Create `~/.token-goat` owner-only, mirroring {@link ensureDataDirPrivate} for the OTHER root. The two roots are not interchangeable and the split is not historical tidiness: what lands here is strictly more sensitive than what lands in the data dir. `session_snapshots/` holds verbatim copies of every file the model read (up to 150 per session, 256 KB each), `sessions/` holds session state and its pending-context sidecars, `ocr-cache/` holds text lifted out of images the user viewed, `image_shrink_cache/` copies of those images, and the blob subdirs hold fetched web bodies. On a stock Debian/Ubuntu box `$HOME` is 0755 and so was this directory, so every local user could read another user's .env files, keys and proprietary source out of the snapshots -- while `saveSessionState` next door went to real lengths to redact secrets before writing into the same tree. Hardening the root makes a child's own mode stop mattering, because traversal is refused at the parent. */
export function ensureHomeDirPrivate(): void {
  const home = tokenGoatHome()
  if (hardenedHomes.has(home)) return
  try {
    // Two steps for the same reason as the data root: `mode` on a recursive create applies to every level, and the parent here is `$HOME`, which is not ours to tighten.
    fs.mkdirSync(path.dirname(home), { recursive: true })
    fs.mkdirSync(home, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      const current = fs.statSync(home).mode & 0o777
      if ((current & 0o077) !== 0) fs.chmodSync(home, current & 0o700)
    }
    // Recorded only on success, for the reason {@link ensureDataDirPrivate} spells out: a memo written before the attempt turns one transient failure into a permanent one.
    hardenedHomes.add(home)
  } catch {
    // Best-effort, as above: the caller's own mkdir runs next and reports the real failure. The next call retries, because the memo above was not reached.
  }
}

/** True when `child` is `parent` or sits beneath it. */
function isUnderRoot(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Harden whichever storage root `dir` falls under, before anything is created inside it. Dispatching on the requested path rather than hardening one fixed root is the fix for a guard that was green about hardening it did not deliver: `storage_dirs_are_hardened` lists `tokenGoatHome` among its roots, but `ensureDirSync` only ever called {@link ensureDataDirPrivate}, and `dataDir() !== tokenGoatHome()`. Two of the eight sites it swept -- `image_ocr.ts`'s `ocr-cache` and `session_store.ts`'s `sessions`, the latter in the guard's own mustInclude -- resolve under the home root and got the umask default. */
/** True when `p` lives under either storage root: the data dir, or `~/.token-goat`. Both roots are derived from the environment and never from a clone, which is what makes them safe for `assertWriteInScope` (bridges/project_scope_guard.ts) to exempt from project confinement -- an install running in project scope still journals what it created and writes its generated hook shim, and neither path can be influenced by the repository being installed into. */
export function isTokenGoatStorage(p: string): boolean {
  return isUnderRoot(p, DATA_DIR) || isUnderRoot(p, tokenGoatHome())
}

export function ensureStorageRootPrivate(dir: string): void {
  if (isUnderRoot(dir, DATA_DIR)) ensureDataDirPrivate()
  if (isUnderRoot(dir, tokenGoatHome())) ensureHomeDirPrivate()
}

export function _resetDataDirCacheForTesting(): void {
  DATA_DIR = defaultDataDir()
  dataDirHardened = false
  hardenedHomes.clear()
}

/** Path to the global SQLite DB. */
export function globalDbPath(): string {
  return path.join(DATA_DIR, 'global.db')
}

/** Path to the TOML config file. */
export function configPath(): string {
  return path.join(DATA_DIR, 'config.toml')
}

/** Filename of the optional per-project config override, checked at the project root. */
export const PROJECT_CONFIG_FILENAME = '.token-goat.toml'

/** Path to a project's optional `.token-goat.toml` config override file. */
export function projectConfigPath(projectRoot: string): string {
  return path.join(projectRoot, PROJECT_CONFIG_FILENAME)
}

/** Canonical TOKEN_GOAT_* environment-variable names. Mirrors the `_ENV_*: Final[str]` constants in config.py. Centralizing the literal strings here keeps callers from drifting on spelling. `as const` preserves the literal types. */
export const ENV_KEYS = {
  COMPACT_ASSIST: 'TOKEN_GOAT_COMPACT_ASSIST',
  COMPACT_ASSIST_LEGACY: 'TOKENWISE_COMPACT_ASSIST',
  BASH_COMPRESS: 'TOKEN_GOAT_BASH_COMPRESS',
  SESSION_BRIEF: 'TOKEN_GOAT_SESSION_BRIEF',
  SKILL_PRESERVATION: 'TOKEN_GOAT_SKILL_PRESERVATION',
  BASH_DEDUP_MIN_BYTES: 'TOKEN_GOAT_BASH_DEDUP_MIN_BYTES',
  WEB_DEDUP_MIN_BYTES: 'TOKEN_GOAT_WEB_DEDUP_MIN_BYTES',
  GREP_DEDUP_MIN_MATCHES: 'TOKEN_GOAT_GREP_DEDUP_MIN_MATCHES',
  GLOB_DEDUP_MIN_MATCHES: 'TOKEN_GOAT_GLOB_DEDUP_MIN_MATCHES',
  LARGE_READ_BYTES: 'TOKEN_GOAT_LARGE_READ_BYTES',
  REPOMAP_COMPACT_THRESHOLD: 'TOKEN_GOAT_REPOMAP_COMPACT_THRESHOLD',
  WEB_CACHE_MAX_FILES: 'TOKEN_GOAT_WEB_CACHE_MAX_FILES',
  WEB_CACHE_MAX_BYTES: 'TOKEN_GOAT_WEB_CACHE_MAX_BYTES',
  WEB_COMPRESS: 'TOKEN_GOAT_WEB_COMPRESS',
  BASH_CACHE_MIN_BYTES: 'TOKEN_GOAT_BASH_CACHE_MIN_BYTES',
  BASH_CACHE_MAX_FILES: 'TOKEN_GOAT_BASH_CACHE_MAX_FILES',
  BASH_CACHE_MAX_BYTES: 'TOKEN_GOAT_BASH_CACHE_MAX_BYTES',
  BASH_CACHE_MAX_BYTES_PER_OUTPUT: 'TOKEN_GOAT_BASH_CACHE_MAX_BYTES_PER_OUTPUT',
  WORKER_WATCHDOG: 'TOKEN_GOAT_WORKER_WATCHDOG',
  WORKER_MAX_POOL: 'TOKEN_GOAT_WORKER_MAX_POOL',
  COMPRESS_PROFILE: 'TOKEN_GOAT_COMPRESS_PROFILE',
  SERVE_DIFF_ON_REREAD: 'TOKEN_GOAT_SERVE_DIFF_ON_REREAD',
  ELIDE_SERVED_LINES: 'TOKEN_GOAT_ELIDE_SERVED_LINES',
  OVERFLOW_GUARD: 'TOKEN_GOAT_OVERFLOW_GUARD',
  OVERFLOW_MAX_TOKENS: 'TOKEN_GOAT_OVERFLOW_MAX_TOKENS',
  HARNESS_OVERRIDE: 'TOKEN_GOAT_HARNESS_OVERRIDE',
  RECONCILE: 'TOKEN_GOAT_RECONCILE',
  RECONCILE_BUDGET_MS: 'TOKEN_GOAT_RECONCILE_BUDGET_MS',
  MCP_TOOLS: 'TOKEN_GOAT_MCP_TOOLS',
  MCP_WITH_HOOKS: 'TOKEN_GOAT_MCP_WITH_HOOKS',
} as const

// Largest symbol body stored in the index; parser.ts re-exports this as MAX_SYMBOL_BODY_CHARS and its docblock carries the full rationale. The value lives here rather than there because db.ts bakes it into the partial index backing checkSymbolBodySize, and parser.ts imports db.ts. Changing it invalidates that index's predicate: bump SCHEMA_VERSION and add a MIGRATIONS step dropping idx_symbols_oversized_body, or the stored index keeps the old threshold.
export const SYMBOL_BODY_CHAR_CAP = 128 * 1024

// One declaration node can name hundreds of symbols, and each of them would otherwise store the whole declaration's text (`const [v0, ..., v899] = source` turned a 4.4 KB line into 3.9 MB of stored bodies). A CSS rule that lists N selectors on N lines is the same shape. Elide the bodies once the span's total contribution would pass SYMBOL_BODY_CHAR_CAP: elided means the empty string, because resolveBody re-slices an empty body from the file at read time, so `read` still serves the whole declaration.
export function fanOutElidesBodies(nameCount: number, declarationChars: number): boolean {
  return nameCount > 1 && nameCount * declarationChars > SYMBOL_BODY_CHAR_CAP
}

/** The most a deny will inline, and the most `symbol` prints across all its matches. Smaller than hooks_skill.ts's COMPACT_INLINE_MAX_BYTES (24_000) because a wrong body here costs a turn the pointer would not have; inline_symbol_answer.ts's decideInline clamps any caller-supplied cap to it, so nothing can raise it. */
export const INLINE_SYMBOL_MAX_BYTES = 12_000

/** Upper bound on the number of symbols fetched in one SQL query for skeleton/outline, and on the number listed in one result. */
export const SKELETON_SYMBOL_CAP = 5000

/** The most symbol rows one file stores: the regex adapters stop here through makeSymbolEmitter, and parseContent in parser.ts applies it to every extractor, tree-sitter and structured ones included. Refs and sections are not bounded by it. */
export const MAX_SYMBOLS_PER_FILE = 10_000

/** Per-process capture cap (stdout and stderr each). Beyond this the child is killed and an overflow marker is appended — 32 MiB covers any real command. Held here, not in bash_runner.ts, so the hook that reads it does not import bash_runner.ts and process_tree.ts. */
export const MAX_CAPTURE_BYTES = 32 * 1024 * 1024
export const MAX_FULL_SCAN_BYTES = 512 * 1024 * 1024
