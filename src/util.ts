/** Cross-cutting helpers shared across token-goat modules. Kept intentionally small: only utilities with no natural owner that would otherwise be duplicated. Imports only Node built-ins and other Layer 1 files. IMPORTANT: `runGit` is the ONLY place in the entire codebase that spawns git. A structural test (tests/guards/git_is_spawned_only_by_runGit.test.ts) scans every src/*.ts for git spawn patterns outside this file and fails if any are found. */

import { chmodSync, chownSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import * as path from 'node:path'

import { createdBackupsFor, forgetCreatedBackup, recordCreatedBackup } from './bridges/created_configs.js'
import { assertWriteInScope } from './bridges/project_scope_guard.js'
import { ensureStorageRootPrivate } from './constants.js'
import { spawnSync } from 'node:child_process'

import { displaySafePath, normalizePath } from './paths.js'
import { compileGuardedRegex } from './regex_guard.js'
import { GIT_DEFAULT_TIMEOUT_MS, GIT_UNBOUNDED } from './types.js'
import type { GitResult, RunGitAsyncOptions, RunGitOptions } from './types.js'

export { normalizePath }
export type { GitResult, RunGitAsyncOptions, RunGitOptions }

export {
  type HookEntryLike,
  type MatcherGroupLike,
  type MatcherGroupWithMatcher,
  stripOwnHooksFromMap,
  stripStaleGroupHooks,
  stripDelimitedBlock,
  upsertDelimitedBlock,
  writeJsonSettings,
  writeConfigText,
  writeIfDifferent,
} from './util_config.js'

export {
  sleepSync,
  isWindows,
  noWindowCreationFlags,
  windowsCmdQuoteArg,
  quoteShellPath,
  quotePowershellPath,
  resolveOnPath,
  resolveSymlinkChain,
  installEpipeGuard,
} from './process_util.js'
import {
  absentExecutable,
  installEntryPath,
  installNodePath,
  plainWindowsPath,
  quoteShellPath,
  quotePowershellPath,
  resolveOnPath,
  resolveSymlinkChain,
  sleepSync,
} from './process_util.js'

export type { SourceEncoding } from './encoding.js'
export {
  stripBom,
  detectSourceEncoding,
  decodeSource,
  encodeSource,
} from './encoding.js'

// Git for Windows puts `cmd/git.exe` (older installs: `bin/git.exe`) first on PATH: a launcher that starts `<root>/mingw64/bin/git.exe` as its child. A timeout (or an output overflow) ends only the direct child, so with the launcher in between the real git survived the call, holding its working directory open and the inherited pipes (measured: Git 2.53 on Windows 11, launcher pid dead, real git.exe alive with that dead pid as parent, `taskkill /T` on the dead pid answers "not found"). Starting the real binary makes the process Node ends the process that matters. A Scoop shim is followed to its target the same way. Not reached: a helper the real git itself started (a clean/smudge filter such as git-lfs), which a synchronous call has no live pid to end. CAPTURE: the windows-latest image of 2026-10-17 (Git 2.56.0.windows.2) has its real git at `Git/ucrt64/bin/git.exe` and no `mingw64/bin/git.exe` (CI run 39003789603: `where git` lists the ucrt64 path, and the old mapping found nothing beside the launcher), so a list of MSYSTEM folder names goes stale when Git for Windows renames the folder; the ones named here are tried first, in this order, and any other folder with a bin/git.exe beside the launcher is the fallback.
const GIT_FOR_WINDOWS_BINARY_DIRS = ['mingw64', 'ucrt64', 'clangarm64', 'clang64', 'mingw32']
// Folders of a Git for Windows root that hold a launcher or tools, never the real git.
const GIT_FOR_WINDOWS_NON_BINARY_DIRS = new Set(['cmd', 'bin', 'usr', 'etc', 'dev', 'tmp', 'var'])
let gitFileCache: { pathEnv: string; file: string } | undefined

/** The real git behind a Git for Windows launcher (`<root>/cmd/git.exe` or `<root>/bin/git.exe`): the `<root>/mingw64|ucrt64|clangarm64|clang64|mingw32/bin/git.exe` beside it (else any other `<root>/<folder>/bin/git.exe`), or null when `launcher` is not laid out that way or no such sibling exists. */
export function realGitBehindLauncher(launcher: string): string | null {
  const dir = path.dirname(launcher)
  const folder = path.basename(dir).toLowerCase()
  if (path.basename(launcher).toLowerCase() !== 'git.exe' || (folder !== 'cmd' && folder !== 'bin')) return null
  const root = path.resolve(dir, '..')
  let siblings: string[] = []
  // Names only, no Dirent type test: a junction or symlink folder is not isDirectory(), and existsSync on its bin/git.exe below decides. The known folders are tried first, and still when the listing fails.
  try { siblings = readdirSync(root).filter((name) => !GIT_FOR_WINDOWS_NON_BINARY_DIRS.has(name.toLowerCase())).sort() } catch { /* the known folders only */ }
  return [...GIT_FOR_WINDOWS_BINARY_DIRS, ...siblings].map((sub) => path.join(root, sub, 'bin', 'git.exe')).find((real) => existsSync(real)) ?? null
}

/** The git.exe a Scoop shim (`shims/git.exe` with `shims/git.shim` holding `path = "<target>"`) starts, or null when there is no readable shim file, it carries extra arguments, or its target is missing. */
function scoopShimTarget(shim: string): string | null {
  let text: string
  try {
    text = readFileSync(path.join(path.dirname(shim), `${path.basename(shim, path.extname(shim))}.shim`), 'utf-8')
  } catch {
    return null
  }
  let target: string | undefined
  for (const raw of text.split(/\r?\n/)) {
    const eq = raw.indexOf('=')
    if (eq === -1) continue
    const key = raw.slice(0, eq).trim()
    if (key === 'args') return null
    if (key === 'path') target = raw.slice(eq + 1).trim().replace(/^"|"$/g, '')
  }
  return target !== undefined && existsSync(target) ? target : null
}

/** The file runGit starts: on Windows the real git behind a launcher or a Scoop shim, otherwise plain `git`. `platform` and `findGit` are parameters only so the path mapping can be run on any platform against a made-up layout; runGit passes neither. The answer is kept for as long as PATH is unchanged and no spawn has failed with ENOENT (runGit drops it then, so a long-lived process recovers after git is uninstalled or a Scoop version folder is removed). */
export function gitExecutable(platform: NodeJS.Platform = process.platform, findGit: () => string | null = () => resolveOnPath('git', 'no-shell')): string {
  if (platform !== 'win32') return 'git'
  const pathEnv = process.env['PATH'] ?? ''
  if (gitFileCache !== undefined && gitFileCache.pathEnv === pathEnv) return gitFileCache.file
  const found = findGit()
  // Never a bare name, which win32 searches in the cwd first; an absent git gets an absolute System32 path.
  let file = found ?? absentExecutable('git', platform)
  if (found !== null) {
    const target = scoopShimTarget(found) ?? found
    const real = realGitBehindLauncher(target)
    if (real !== null) file = real
    else if (target !== found) file = target
  }
  gitFileCache = { pathEnv, file }
  return file
}

// Defined in types.ts (a leaf) and re-exported here, so a test can lower the default by mocking that one module while runGit still reads it.
export { GIT_DEFAULT_TIMEOUT_MS, GIT_UNBOUNDED }

/** The argument list every git call of this codebase starts with, shared so a second spawn path cannot drift from runGit: no optional locks, fsmonitor off, unquoted paths, and for a `diff` the flags that keep a repository's diff drivers from running. */
export function gitInvocation(args: readonly string[]): string[] {
  const subArgs = args[0] === 'diff' ? [args[0], '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args
  // A --stat diff refreshes the index by default, which takes .git/index.lock and rewrites the index; the name and patch forms are left as git runs them.
  const stat = args[0] === 'diff' && args.includes('--stat') ? ['-c', 'diff.autoRefreshIndex=false'] : []
  return [
    '--no-optional-locks',
    '-c', 'core.fsmonitor=',
    '-c', 'core.quotepath=false',
    ...stat,
    ...subArgs,
  ]
}

/** Forget the git executable gitExecutable resolved, so the next call looks again: runGitAsync calls this when the file it started is gone (ENOENT), as runGit does for its own spawn failure. */
export function forgetGitExecutable(): void {
  gitFileCache = undefined
}

/** The limit a git call runs under, shared by runGit and runGitAsync so the two cannot disagree: undefined only for {@link GIT_UNBOUNDED}. A configured 0 reads as "no limit" to spawnSync, which is the hang the default ends, and a negative or NaN value is no bound either. */
export function gitTimeoutMs(asked: RunGitOptions['timeoutMs']): number | undefined {
  if (asked === GIT_UNBOUNDED) return undefined
  return (typeof asked === 'number' && asked > 0 && Number.isFinite(asked) ? asked : undefined) ?? GIT_DEFAULT_TIMEOUT_MS
}

// git(1) switches that change how a pathspec reads; the `:(literal)` pathspecs this code builds need them off.
const GIT_PATHSPEC_ENV = {
  GIT_LITERAL_PATHSPECS: '0',
  GIT_GLOB_PATHSPECS: '0',
  GIT_ICASE_PATHSPECS: '0',
} as const

/** Every git child's environment: the parent's with the pathspec switches off, shared by both runners. */
export function gitSpawnEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ...GIT_PATHSPEC_ENV }
}

/** Run git and return its captured output. With {@link runGitAsync}, the only git spawn sites in the codebase. Always: - prepends `-c core.fsmonitor=` to disable fsmonitor (prevents it from interfering with or being slowed by the agent's own git operations); - for a `diff` subcommand specifically, inserts `--no-ext-diff --no-textconv` right after it, so a repo-local `.gitattributes` diff driver or textconv filter can never run as a side effect of a `diff` call this codebase makes on the caller's behalf -- defense-in- depth against a malicious `.gitattributes`/git config in a repo this tool is pointed at. Deliberately NOT done via `-c diff.external=`/`-c core.attributesfile=`: an *empty* `diff.external` value is not "disabled" to git, it is a literal empty-string command to spawn, so `-c diff.external=` makes every diff fail with "cannot spawn : No such file or directory" -- confirmed by hand against a real repo. `--no-ext-diff`/`--no-textconv` are the flags git itself documents for this, and only `diff` (not `status`/`add`/etc., which don't accept them) needs them; - passes `windowsHide: true` so no console window flashes on Windows; - passes the args array directly (no shell, so nothing is shell-escaped). Output is decoded as UTF-8. Every call is bounded: `timeoutMs` when it is a positive number, else {@link GIT_DEFAULT_TIMEOUT_MS}; only the named {@link GIT_UNBOUNDED} runs without a limit. A spawn failure (git not on PATH) surfaces as exit -1 with the error message on `stderr` rather than throwing, and `timedOut` is set when the cause was `timeoutMs`, so a caller can tell a git that was too slow from one that could not start. */
export function runGit(args: string[], opts: RunGitOptions = {}): GitResult {
  const timeout = gitTimeoutMs(opts.timeoutMs)
  const result = spawnSync(gitExecutable(), gitInvocation(args), {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    // graceful: on POSIX SIGTERM lets git remove its lock files; on win32 SIGTERM ends git at once
    ...(timeout !== undefined ? { timeout, killSignal: 'SIGTERM' } : {}),
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    env: opts.env !== undefined ? { ...gitSpawnEnv(), ...opts.env } : gitSpawnEnv(),
    encoding: 'utf-8',
    windowsHide: true,
    maxBuffer: 200 * 1024 * 1024,
  })

  if (result.error) {
    // CAPTURE: Node 24.12 on Windows 11 reports a spawnSync timeout as error.code ETIMEDOUT (signal SIGTERM), and a missing binary, a missing cwd, a maxBuffer overflow as ENOENT, ENOENT, ENOBUFS.
    const code = (result.error as NodeJS.ErrnoException).code
    const timedOut = code === 'ETIMEDOUT'
    if (code === 'ENOENT') gitFileCache = undefined
    // Every spawn error leaves git without an exit code of its own, so it is unfinished too; a missing binary or directory is told apart by the message, not by this flag.
    return { stdout: '', stderr: String(result.error.message ?? result.error), exitCode: -1, unfinished: true, ...(timedOut ? { timedOut } : {}) }
  }

  if (result.status === null) {
    // A child that ended without an exit status (by a signal, or with neither) has no verdict to give: the answer is unknown, never the exit code a caller would read as a verdict.
    const signal = result.signal ?? undefined
    const note = signal === undefined ? 'git ended with no exit code' : `git was killed by ${signal}`
    return { stdout: '', stderr: note, exitCode: -1, unfinished: true, ...(signal === undefined ? {} : { signal }) }
  }

  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    exitCode: result.status,
    unfinished: false,
  }
}

/** {@link runGitAsync} (src/git_async.ts), loaded when the call is made. A hook runs git only after it has decided to, and a hook entry that imported git_async.ts statically would carry it and process_tree.ts into every hook process; the module loads once per process, so the long-lived hook server pays for it once. Same arguments, limit and result as runGitAsync, and like it never rejects: a chunk that fails to load (a missing or replaced file under a long-lived hook server) is the unfinished result of runGit, exit -1 with the reason in `stderr`, so a hook goes on to the rest of its work. */
export async function runGitAsyncLazy(args: string[], opts?: RunGitAsyncOptions): Promise<GitResult> {
  try {
    const { runGitAsync } = await import('./git_async.js')
    return await runGitAsync(args, opts)
  } catch (err) {
    return { stdout: '', stderr: String((err as Error).message ?? err), exitCode: -1, unfinished: true }
  }
}

// Case-insensitive filesystems (Windows, macOS) treat C:/Foo and C:/foo as the same path; normalizePath only lowercases the drive letter, so path-equality and dedup comparisons must fold the whole string. TOKEN_GOAT_CASE_INSENSITIVE_FS ('1' or '0') overrides the platform default for deterministic cross-platform tests.
//
// Defined in path_containment.ts and re-exported here, unchanged, so every existing `import { foldPath } from './util.js'` keeps working. The definitions had to leave this file because isInsideRoot needs them and isInsideRoot must be importable by util.ts without the import reaching project.ts -- see path_containment.ts's header for the cycle that caused.
export { foldCase, foldPath, foldCaseForContainment, foldPathForContainment, isCaseInsensitiveFs } from './path_containment.js'
// Imported as well as re-exported: this file has its own callers of foldPath below.
import { foldPath } from './path_containment.js'
import { echoedValue } from './hint_suggestion_guard.js'

/** Best-effort file size in bytes, or null when the path cannot be stat'd or isn't a regular file. */
export function statSize(absPath: string): number | null {
  try {
    const st = statSync(absPath)
    return st.isFile() ? st.size : null
  } catch {
    return null
  }
}

/** Errno codes worth retrying on Windows when a file is briefly locked. */
const RETRYABLE_ERRNO: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'ETXTBSY'])

function isRetryable(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && RETRYABLE_ERRNO.has(code)
}

function isEExist(err: unknown): boolean {
  return errnoCode(err) === 'EEXIST'
}

function errnoCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
}

/** Create a directory recursively, ignoring EEXIST errors from concurrent mkdir races. Node.js `mkdirSync(..., { recursive: true })` is not atomic: the existence check and actual mkdir syscall have a TOCTOU (time-of-check-to-time-of-use) window where two concurrent calls can both pass the check but only one wins the actual mkdir, leaving the second with an EEXIST error despite `recursive: true`. This is a known issue on Windows and some Unix systems. This function catches and ignores EEXIST specifically (the desired end-state — the directory exists — is already true), while propagating all other errors. */
export function ensureDirSync(dir: string): void {
  // Confinement first, before the mkdir: a recursive create walks through a directory symlink a clone checked in, so `.github` linked out of the tree makes the "create the parent" step itself land outside. See bridges/project_scope_guard.ts for why this is enforced here rather than at each installer.
  assertWriteInScope(dir)
  // token-goat has TWO storage roots -- the data dir (cached pages, command output, index DBs) and `~/.token-goat` (session snapshots, session state, OCR and image caches) -- and both are created owner-only before any child lands inside them. Hardening only the data root was a live hole: half the sites a sweep had already visited resolve under the home root instead. Cheap: memoized to one syscall per root per process, and the root that does not contain `dir` is not touched at all.
  ensureStorageRootPrivate(dir)
  try {
    mkdirSync(dir, { recursive: true })
  } catch (err) {
    if (!isEExist(err)) {
      // Propagate all errors except EEXIST (EACCES, ENOSPC, EINVAL, etc.)
      throw err
    }
    // Directory exists; the race condition resolved successfully.
  }
}

/** Runs `fn`, retrying up to 5 times with a `50 * attempt` ms backoff when it throws a transient Windows file-lock error (EPERM/EBUSY/ETXTBSY) -- the errno set a brief AV-scanner/search-indexer lock on the destination produces. Any other error, or the 5th consecutive failure, propagates immediately. Shared by every fs mutation in this codebase that can race a transient Windows lock: atomicWriteCore's rename below, and cli.ts's `atomicWriteBuffer` rename (which nests its own EXDEV cross-device fallback inside `fn`, so a successful fallback still counts as success here). */
export function withRetryOnLock(fn: () => void): void {
  let lastErr: unknown
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      fn()
      return
    } catch (err) {
      lastErr = err
      if (!isRetryable(err) || attempt === 5) throw err
      sleepSync(50 * attempt)
    }
  }
  // Unreachable: the loop either returns or throws, but satisfies tsc.
  throw lastErr
}

function writePathKey(filePath: string): string {
  return foldPath(normalizePath(path.resolve(filePath)))
}

/** Files whose writes are held in memory while an install is probed; undefined when nothing is staged. */
let stagedWrites: Map<string, { bytes?: Buffer }> | undefined

/** Run `work` with atomic writes to `files` held back; returns the bytes each file was last given. */
export function withStagedWrites<T>(
  files: readonly string[],
  work: () => T,
): { result: T; staged: Map<string, Buffer> } {
  const stageKey = (f: string): string => writePathKey(f)
  const held = new Map<string, { bytes?: Buffer }>(files.map((f) => [stageKey(f), {}]))
  const outer = stagedWrites
  stagedWrites = held
  try {
    const result = work()
    const staged = new Map<string, Buffer>()
    for (const f of files) {
      const bytes = held.get(stageKey(f))?.bytes
      if (bytes !== undefined) staged.set(f, bytes)
    }
    return { result, staged }
  } finally {
    stagedWrites = outer
  }
}

/** Maps filling with the bytes each path (keyed by `foldPath(path.resolve(p))`) was last published with. */
const writeTraces: Map<string, Buffer>[] = []

/** Run `work`, recording in `into` the bytes each atomic write published (not a held one), even on a throw. */
export function tracingWrites<T>(into: Map<string, Buffer>, work: () => T): T {
  writeTraces.push(into)
  try {
    return work()
  } finally {
    writeTraces.splice(writeTraces.lastIndexOf(into), 1)
  }
}

/** Options for the atomic writers; `flush` asks for an fd flush before the temp file is closed and renamed, for a file the user owns (a host settings file, an instruction file, config.toml). Hooks, session files, caches and indexes leave it off. */
export interface AtomicWriteOptions {
  readonly flush?: boolean
}


/** Flush the file at `p` to disk; any refusal (a missing file, a read-only copy, a file system without flush) is ignored. */
function flushPathQuietly(p: string): void {
  let fd: number | undefined
  try {
    fd = openSync(p, 'r+')
    fsyncSync(fd)
  } catch {
    // ignore: a flush that cannot happen leaves the copy as it was
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Shared atomic-write core for text and bytes. Writes `content` to a sibling temp file (created with 0o600 so it is never world-readable even transiently on POSIX), then renames over `dest`. On Windows a brief exclusive-lock window can make the rename fail with EPERM/EBUSY/ETXTBSY; we retry up to 5 times with a `50 * attempt` ms backoff. Any failure past this point -- a failed write (ENOSPC, EIO, ...) just as much as a failed rename -- tries to remove the temp file (twice) before the original error propagates; removal is best effort, so a `.tmp` file can remain next to `dest` when the unlink is refused. On POSIX the temp takes the destination's mode and, when they differ and the chown is allowed, its uid and gid; ACLs and extended attributes are not carried over. */
function atomicWriteCore(requested: string, content: string | Uint8Array, options?: AtomicWriteOptions): void {
  assertWriteInScope(requested)
  const held = stagedWrites?.get(writePathKey(requested))
  if (held !== undefined) {
    held.bytes = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content)
    return
  }
  // Write through a symlinked destination (a dotfiles setup) so the link survives: renaming the temp file over the link itself would replace the link with a regular file and leave its target untouched. Scope is checked again on the real file, so a project-scope link is followed only where it stays inside the project.
  const dest = resolveSymlinkChain(requested)
  if (dest !== requested) assertWriteInScope(dest)
  // A link left unfollowed is another user's (a planted link is the threat); a rename would replace it.
  if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const why = 'a symbolic link owned by another user, which is neither followed nor replaced'
    throw Object.assign(
      new Error(`refusing to write ${requested}: it is ${why}; remove it or use a file you own`),
      { code: 'EPERM' },
    )
  }
  // Two-component temp name: pid + high-resolution time avoids collisions across concurrent and rapid sequential writes to the same path.
  const tmp = `${dest}.${process.pid}.${process.hrtime.bigint().toString()}.tmp`

  // dest's parent directory is normally created as a side effect of an earlier operation (getDb() mkdir's DATA_DIR before opening global.db), but a genuinely first write into a fresh data dir -- a brand-new machine's very first `token-goat config set`, or a freshly isolated test DATA_DIR with no prior DB/session activity -- has no such earlier creator and openSync below throws ENOENT. ensureDirSync is the existing race-safe mkdir helper used elsewhere in this file; ENOENT here was reproduced for real via saveConfig() as the first write into a fresh isolated test data dir.
  ensureDirSync(path.dirname(dest))

  try {
    // mode 0o600: owner read/write only (no effect on Windows ACLs, but harmless).
    const fd = openSync(tmp, 'w', 0o600)
    try {
      // Encode ourselves so we control the encoding; a Buffer write avoids the CRLF translation a text-mode stream could apply on Windows.
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content)
      // Advance by the returned count so a short write is finished, never renamed into place; a zero return with bytes left throws.
      let offset = 0
      do {
        const written = writeSync(fd, buf, offset, buf.length - offset)
        if (written === 0 && offset < buf.length) {
          throw Object.assign(new Error(`short write: ${offset} of ${buf.length} bytes written`), { code: 'EIO' })
        }
        offset += written
      } while (offset < buf.length)
      if (options?.flush === true) {
        try {
          fsyncSync(fd)
        } catch {
          // ignore: a flush the file system refuses (EINVAL, ENOTSUP, EPERM) is not a failed write
        }
      }
    } finally {
      closeSync(fd)
    }

    // Preserve the destination's existing file mode (e.g. the exec bit on a committed script) across the rewrite. On POSIX, renaming the 0o600 temp file over dest would otherwise silently drop dest's permissions -- git then reports a 100755->100644 mode change and the file stops being executable. A brand-new dest has no mode to inherit, so it keeps the 0o600 default. No-op on Windows (chmodSync has no effect there).
    try {
      // lstat, not stat: `dest` is only still a link when resolveSymlinkChain declined to follow it, and the rename then replaces the link, so the mode of whatever it points at is not this file's to inherit.
      const destStat = lstatSync(dest)
      if (!destStat.isSymbolicLink()) {
        // Keep the owner too, before the chmod (a chown clears setuid bits); a refused chown (EPERM, not root) never fails the write.
        if (process.platform !== 'win32') {
          try {
            const tmpStat = lstatSync(tmp)
            if (tmpStat.uid !== destStat.uid || tmpStat.gid !== destStat.gid) {
              chownSync(tmp, destStat.uid, destStat.gid)
            }
          } catch {
            // ignore: owner preservation is best-effort
          }
        }
        chmodSync(tmp, destStat.mode)
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }

    withRetryOnLock(() => renameSync(tmp, dest))
    const published = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content)
    for (const trace of writeTraces) {
      trace.set(writePathKey(requested), published)
      if (dest !== requested) trace.set(writePathKey(dest), published)
    }
  } catch (err) {
    // Clean up the orphaned temp file on ANY failure past this point, not just a failed rename: the temp file is created by openSync before the write attempt, so it exists (and leaks) whether the write or the rename is what failed. Best-effort: a failed cleanup-unlink must never mask the original error.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        unlinkSync(tmp)
        break
      } catch (unlinkErr) {
        // gone already counts as done; any other refusal gets one more try, and is never the error thrown
        if ((unlinkErr as NodeJS.ErrnoException).code === 'ENOENT') break
      }
    }
    throw err
  }
}

/** Atomically write UTF-8 text to `filePath` via a temp file + rename. Avoids partial writes if the process is killed mid-flight. The temp file is created with 0o600 permissions. Retries the rename on transient Windows file-lock errors (EPERM/EBUSY/ETXTBSY) up to 5 times. */
export function atomicWriteText(filePath: string, content: string, options?: AtomicWriteOptions): void {
  atomicWriteCore(filePath, content, options)
}

/** Atomically write raw bytes to `filePath` via a temp file + rename. Same guarantees as {@link atomicWriteText} but for binary content; writing bytes directly avoids the CRLF doubling a text path could introduce on Windows. */
export function atomicWriteBytes(filePath: string, content: Buffer | Uint8Array, options?: AtomicWriteOptions): void {
  atomicWriteCore(filePath, content, options)
}

/** Outcome of an {@link installSingleFilePlugin} call. */
export interface SingleFilePluginInstallResult {
  readonly filePath: string
  /** True when the file on disk was already byte-identical to the current template (no write needed). */
  readonly alreadyInstalled: boolean
}

/** Read-only twin of {@link installSingleFilePlugin}: true if the file or its sidecar is stale. */
export function isSingleFilePluginStale(filePath: string, sidecarPath: string, template: string): boolean {
  let existing: string | undefined
  try {
    existing = readFileSync(filePath, 'utf8')
  } catch {
    existing = undefined
  }
  if (existing !== template) return true
  let entryPath: unknown
  try {
    entryPath = (JSON.parse(readFileSync(sidecarPath, 'utf8')) as { entryPath?: unknown }).entryPath
  } catch {
    entryPath = undefined
  }
  return typeof entryPath !== 'string' || !existsSync(entryPath)
}

/** Install a single-file, no-merge-target plugin/extension (pi's extension, opencode's plugin): write `template` to `filePath` unless it's already byte-identical, and unconditionally refresh the `{entryPath: process.argv[1]}` sidecar next to it so a stale sidecar gets fixed even when the plugin file itself needs no update. */
/** Generic single-file plugin installer for harnesses (Grok, Kimi, etc.) that load a plugin from a single path. Writes the template if missing, and writes a sidecar JSON recording the entryPath. Confined within projectRoot when writing project-scoped configs. */
export function installSingleFilePlugin(filePath: string, sidecarPath: string, template: string): SingleFilePluginInstallResult {
  let existing: string | undefined
  try {
    existing = readFileSync(filePath, 'utf8')
  } catch {
    existing = undefined
  }

  const entryPath = installEntryPath()
  if (entryPath) {
    ensureDirSync(path.dirname(filePath))
    atomicWriteText(sidecarPath, JSON.stringify({ entryPath }))
  }

  if (existing === template) {
    return { filePath, alreadyInstalled: true }
  }

  ensureDirSync(path.dirname(filePath))
  atomicWriteText(filePath, template)
  return { filePath, alreadyInstalled: false }
}

/** Delete one file, refusing it if the running install declared a project scope this path leaves. The write half of containment was made a property of the helpers (`backupFile`, `ensureDirSync`, `atomicWriteCore`, `upsertDelimitedBlock`); the DESTRUCTIVE half was not, and "the write helpers themselves refuse a write the declared root does not contain" reads as a completed boundary while an unlink walks straight through it. `unlinkSync` removes the LINK rather than its target, so a leaf symlink is harmless here -- but a DIRECTORY symlink above the leaf is not: `uninstall --pi --local` on a clone that checked `.pi/extensions` in as a junction deletes the real file at the junction target, outside the tree entirely. Fixed leaf names bound the harm to files token-goat chose the names of; they do not bound WHERE those names resolve, which is the whole point of resolving through links before deciding. Returns true when a file was actually removed, so callers keep the `unlinkSync`-in-a-try semantics they had. A refusal THROWS rather than returning false: a caller that cannot tell "there was nothing to delete" from "I was refused" would report a clean uninstall of a file still sitting outside the tree. A delete that fails for any reason other than "already gone" (EPERM, EBUSY, EACCES, EISDIR) still returns false, but names the path on stderr and records it for {@link takeFailedRemovals}, so a caller that reports success on false cannot leave the file on disk unnoticed. */
export function removeFileInScope(p: string): boolean {
  assertWriteInScope(p)
  try {
    unlinkSync(p)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return false
    failedRemovals.push(p)
    process.stderr.write(`token-goat: could not remove ${displaySafePath(p)}: ${code ?? 'unknown error'}\n`)
    return false
  }
}

/** Paths {@link removeFileInScope} could not delete since the last call. Uninstall drains this at the end and exits 1 when any remain. */
const failedRemovals: string[] = []

/** Return the paths {@link removeFileInScope} could not delete and clear the record, so the next call reports only new failures. */
export function takeFailedRemovals(): string[] {
  return failedRemovals.splice(0)
}

/** Remove an empty directory within the project or user scope, e.g. an empty `.vscode` folder left behind after removing a configuration file. */
export function removeEmptyDirInScope(dirPath: string): boolean {
  assertWriteInScope(dirPath)
  try {
    const entries = readdirSync(dirPath)
    if (entries.length === 0) {
      rmdirSync(dirPath)
      return true
    }
    return false
  } catch {
    return false
  }
}

/** Remove a single-file plugin/extension and its entry sidecar (see {@link installSingleFilePlugin}). Returns true when the main file was actually present and removed; false when nothing was installed (no write occurs either way). */
export function uninstallSingleFilePlugin(filePath: string, sidecarPath: string): boolean {
  // The sidecar's removal is best-effort (an install predating it has none), but it is still scope-checked: it sits in the same attacker-choosable directory as the plugin file.
  removeFileInScope(sidecarPath)
  return removeFileInScope(filePath)
}

/** Copy `p` to a timestamped `<p>.bak.<ISO-with-dashes>` sibling before an in-place overwrite, so a bad merge or corrupt rewrite has a recovery copy. No-op if `p` doesn't exist yet (nothing to back up). */
// Caps how many timestamped backups pile up per file. backupFile runs on every install/ uninstall of a harness's hook config (install.ts, codex_install.ts, copilot_cli_install.ts, gemini_install.ts, openclaw_install.ts), so a config directory a user re-installs into repeatedly would otherwise accumulate one .bak.<timestamp> file forever.
const MAX_BACKUPS_PER_FILE = 5

/** Distinct `.bak` names tried for one timestamp before the collision is reported as a real error. Each attempt is one attacker-planted link or one genuine same-millisecond backup; a handful is far more than either produces, and the bound is what keeps a directory somebody has filled with planted links from spinning here. */
const MAX_BACKUP_NAME_ATTEMPTS = 16

export function backupFile(p: string, options?: AtomicWriteOptions): void {
  // Before the existsSync, so the refusal does not depend on whether the link has a live target.
  assertWriteInScope(p)
  if (!existsSync(p)) return
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let backupPath: string
  for (let attempt = 0; ; attempt++) {
    // Suffix from the second attempt on, so the ordinary name stays exactly `<p>.bak.<ISO>` and every existing reader of that shape (pruneOldBackups' ledger, the uninstall sweep, the `.bak.\d{4}-` filters in the install tests) is unaffected.
    backupPath = attempt === 0 ? `${p}.bak.${stamp}` : `${p}.bak.${stamp}-${attempt}`
    try {
      // COPYFILE_EXCL: fail rather than write through an existing destination. Without it a `.bak.<ISO>` path a repository checked in as a symlink is a write primitive -- copyFileSync follows a destination link and lands the source's bytes wherever it points. The source side is handled by the caller: assertProjectScopeTarget (bridges/project_scope_guard.ts) refuses a project-scope path that resolves outside the project before any read or backup runs.
      copyFileSync(p, backupPath, fsConstants.COPYFILE_EXCL)
      break
    } catch (err) {
      // EEXIST is the ONE error retried, and retrying it never weakens the link defence: EXCL is set on every attempt, so an occupied name is skipped rather than written through. The installer needs this: `installVscode` in project scope backs up the same instructions file twice in one process (writeGuidance, then syncVisualStudioProjectGuidance -> upsertDelimitedBlock), and the two calls land 4-6 ms apart -- inside one millisecond on faster hardware, where an unhandled EEXIST would abort the install outright. Failing loudly is not the safe direction when the collision is with token-goat's own earlier backup.
      if (!isEExist(err) || attempt >= MAX_BACKUP_NAME_ATTEMPTS - 1) throw err
    }
  }
  if (options?.flush === true) flushPathQuietly(backupPath)
  // Recorded at the instant it is created, so uninstall can later delete this file and no other. Nothing else identifies it: the name is one a user could have chosen too.
  recordCreatedBackup(backupPath)
  pruneOldBackups(p)
}

function pruneOldBackups(p: string): void {
  // The candidate set is the ledger, not a directory listing: a user's own file matching the `.bak.<stamp>` shape was never recorded, so it is never even considered for deletion.
  const backups = createdBackupsFor(p)
  const excess = backups.length - MAX_BACKUPS_PER_FILE
  for (const stalePath of backups.slice(0, Math.max(0, excess))) {
    try {
      // A false return also means a failed delete, so the entry stays until a later prune or uninstall can remove the file.
      if (removeFileInScope(stalePath) || !leftBehind(stalePath)) forgetCreatedBackup(stalePath)
    } catch {
      // Best-effort cleanup; a failed unlink here shouldn't fail the caller's backup.
    }
  }
}

/** True unless `p` is verifiably absent (ENOENT), so a backup that could not be deleted keeps its ledger record. */
function leftBehind(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

// Per-file ceiling on a single file's contribution to a bytes-saved stat's counterfactual "what reading it whole would have cost" side, deliberately NOT read from config: it's derived from two independent, unrelated sources landing within 8% of each other -- token-goat's own FILE_TYPE_THRESHOLDS.generic (src/hints/file_type_handler.ts) is 100_000, the size above which token-goat itself intercepts an unrecognized file rather than letting it be read whole, so "the agent would have read the whole file" is contradicted by token-goat's own behavior past that point; and Claude Code's Read tool truncates at 2000 lines by default, which at this repo's measured ~54 bytes/line (read_commands.ts: 271,673 bytes / ~5000 lines) puts Read's real ceiling at ~108,000 bytes -- and it stays a hardcoded constant rather than a config knob because coupling the ledger's unit to a user-configurable threshold would let a config change silently rewrite historical stat comparability. Lives in util.ts rather than beside its original caller (sumFileSizes) because the re-read hook credits the same counterfactual per file and must not import read_commands.ts to say so: that module's eval cost is a large share of hook startup.
export const PER_FILE_COUNTERFACTUAL_CEILING = 100_000

/** Bytes a surgical-read CLI command may honestly claim it saved against reading `file` whole. The naive form these commands shipped with -- `fullSourceBytes - emittedBytes` -- prices the counterfactual as "the model would have loaded every byte of the source into context", which is false for exactly the inputs this family handles: a `pdf-meta` of a 40 MB scan credited all 40 MB against a dozen lines of metadata, and no Read of that file could ever have cost that, because the harness truncates and (per {@link PER_FILE_COUNTERFACTUAL_CEILING}) token-goat itself intercepts rather than serving a file that large whole. Capping the counterfactual -- not the emitted side -- is the same correction already applied on the hook path by `counterfactualCredit` in hooks_read.ts and by the deny credit in hooks_mcp.ts. Floor of 1 rather than 0, matching what these call sites already did: a command that emitted more than its capped counterfactual still records an event, so the kind's row count stays a true usage count. Only the credited magnitude changes. */
export function cappedSourceBytesSaved(fullSourceBytes: number, emittedBytes: number): number {
  return Math.max(1, Math.min(fullSourceBytes, PER_FILE_COUNTERFACTUAL_CEILING) - emittedBytes)
}

/** Body size below which collapsing an identical re-read cannot pay for itself: the replacement pointer is itself ~150 bytes. The real floor is the shared `bash_compress.min_net_savings_bytes` gate applied at the collapse site; this is only the cheap pre-check that avoids a hash and a cache lookup for output that could never qualify. Lives here rather than beside the collapse in hooks_bash.ts because both ends of that feature need it and neither hook module may import the other: each registers its hooks at module scope, so importing across them would arm one surface's handlers from the other's process. The producer side (hooks_read.ts) skips storing a slice smaller than this floor, since a stored body can only ever match a later read that is itself at least this large. */
export const IDENTICAL_READ_MIN_BODY_BYTES = 512

/** True when every line of `needle` appears as a contiguous, line-aligned run inside `haystack`. Line-aligned deliberately. A plain substring test would report a match when the new output merely starts mid-line inside the old one, and the lines withheld on the strength of that would not be the lines the model was actually shown. Wrapping both sides in newlines forces the match to begin at a line start and end at a line end, so a hit means the exact lines were served verbatim. One trailing newline is stripped from each side first, since the same run of lines is spelled with and without it depending on the command, and comparing raw would call those two different. Nothing else is normalized: CR is left in place, so a body that changed only its line endings correctly fails to match rather than being treated as already served. Lives here because both hook modules that withhold an already-served body need it -- the shell collapse and the read-side deny -- and neither may import the other: each registers its hooks at module scope. */
export function containsLineRun(haystack: string, needle: string): boolean {
  const h = haystack.endsWith('\n') ? haystack.slice(0, -1) : haystack
  const n = needle.endsWith('\n') ? needle.slice(0, -1) : needle
  if (n.length === 0 || n.length > h.length) return false
  return ('\n' + h + '\n').includes('\n' + n + '\n')
}

/** True when the last `minChainLength` slices in `ranges` (oldest first, the window being asked for now included by the caller) each advance from the one before, forward or backward, with a gap of at most 60 lines or an overlap of at most 25: the shape of a caller paging through a file, not of one jumping between distant parts of it. */
export function isSequentialPagingChain(ranges: ReadonlyArray<readonly [number, number]>, minChainLength: number = 3): boolean {
  if (ranges.length < minChainLength) return false
  const slice = ranges.slice(-minChainLength)
  const steps = (isStep: (prev: readonly [number, number], curr: readonly [number, number]) => boolean): boolean => slice.every((curr, i) => i === 0 || isStep(slice[i - 1]!, curr))
  const inReach = (gap: number): boolean => gap >= -25 && gap <= 60
  return steps(([s1, e1], [s2]) => s2 > s1 && inReach(s2 - e1)) || steps(([s1], [s2, e2]) => s2 < s1 && inReach(s1 - e2))
}

// Bounds how long withFileLock waits behind another holder before giving up (never hangs the caller indefinitely), and how old an unreleased lock file must be before a crashed holder's lock is treated as abandoned and stolen.
const LOCK_WAIT_MS = 2000
const LOCK_STALE_MS = 5000

// Larger wait budget for hot, contended withFileLock call sites (e.g. session_store.ts's saveSessionState, config_commands.ts's `config set`, model_download_gate.ts's updateRecord) where the default LOCK_WAIT_MS can plausibly be missed under real machine load even though no lock holder is actually stuck. Falling back to an unprotected write on that miss reintroduces the exact clobber the lock exists to prevent, precisely when contention (and therefore risk) is highest -- so these call sites wait much longer instead. An actually-wedged holder still gets its lock stolen well before this via withFileLock's own staleMs abandonment check, so this only lengthens the wait for genuine, resolving contention, not a real hang.
export const LOCK_WAIT_MS_HARDENED = 15_000

// How long a lock whose holder is still running is honoured past staleMs. A holder's liveness is read from the pid its token carries, and a pid can be reused once its process is gone, so a lock naming a live process is still taken once it is this old; a legitimate holder never blocks a session save or a config write for anything close to this.
const LOCK_LIVE_HOLDER_MAX_MS = 60_000

// How long withFileLock keeps retrying a lock create that Windows refuses with EPERM and nothing else. A lock file being deleted stops refusing within milliseconds, so a refusal this long is a permission the caller will not get by waiting.
const LOCK_EPERM_RUN_MS = 1000

/** How long withFileLock sleeps before its `attempt`th retry: the 20 ms-per-attempt backoff, capped at 200 ms and at a fiftieth of the wait budget so a short budget still gets about fifty looks at the lock. A holder that releases and re-takes the lock in a tight loop is free for only a moment between its turns, so a waiter that looks five times in 500 ms (20, 40, 60, 80, 100 ms) can find it held every time while nothing is stuck; measured on Windows, two such savers lost an entry in 5 of 11 runs of tests/session_store_race.test.ts, each at a skipped save whose lock was 0-2 ms old. */
export function lockPollMs(attempt: number, waitMs: number): number {
  return Math.max(1, Math.min(20 * attempt, 200, Math.floor(waitMs / 50)))
}

/** Whether the process that wrote lock token `token` (`<pid>:<hrtime>`) is still running and is not this one. A token naming no pid, a pid that is gone, or this process's own pid (a synchronous holder here has already returned or thrown, and released) reads as not alive, so that lock is judged by its age alone. `EPERM` means the process exists under another user, which is alive. */
function lockHolderAlive(token: string): boolean {
  const pid = Number(/^(\d+):/.exec(token)?.[1])
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether the lock file at `lockPath` was left by a holder that crashed: older than `staleMs` with its holder gone, or older than LOCK_LIVE_HOLDER_MAX_MS whoever holds it. A lock dated more than `staleMs` in the future has no age to judge by, so only its holder counts. Throws what statSync or readFileSync throws. */
function lockAbandoned(lockPath: string, staleMs: number): boolean {
  const age = Date.now() - statSync(lockPath).mtimeMs
  if (age < -staleMs) return !lockHolderAlive(readFileSync(lockPath, 'utf8'))
  return age > staleMs && (age > Math.max(staleMs, LOCK_LIVE_HOLDER_MAX_MS) || !lockHolderAlive(readFileSync(lockPath, 'utf8')))
}

/** Removes an abandoned lock at `lockPath`, one waiter at a time. Two waiters that both judged the same lock abandoned would otherwise each unlink it, and the second unlink could land on the lock the first had just created, letting two holders in. So the steal runs only under a `.steal` guard file, and the lock is judged again under it before the unlink. Returns true only when the lock is gone afterwards (removed here, or already gone), so a caller that retries at once has something new to find; it returns false when another waiter holds the guard, when the lock was judged live under the guard, or when the unlink was refused (EPERM or EBUSY while another process holds the file open on Windows). A guard older than `staleMs` was left by a waiter that crashed mid-steal and is removed for the next attempt. */
function stealAbandoned(lockPath: string, staleMs: number): boolean {
  const guardPath = `${lockPath}.steal`
  try {
    writeFileSync(guardPath, '', { flag: 'wx' })
  } catch (err) {
    try {
      if (isEExist(err) && Date.now() - statSync(guardPath).mtimeMs > staleMs) unlinkSync(guardPath)
    } catch {
      // the guard went away or is still being deleted; the next attempt sees which
    }
    return false
  }
  let gone = false
  try {
    if (lockAbandoned(lockPath, staleMs)) {
      unlinkSync(lockPath)
      gone = true
    }
  } catch (err) {
    // Already released (ENOENT) is a free lock; any other refusal removed nothing, and the caller must pause and watch its deadline.
    gone = errnoCode(err) === 'ENOENT'
  } finally {
    try {
      unlinkSync(guardPath)
    } catch {
      // a guard left behind ages out and is removed by the next waiter
    }
  }
  return gone
}

/** Runs `fn` while holding an exclusive lock at `lockPath`, so the same critical section never runs concurrently across separate OS processes. The mutex primitive is an atomic exclusive-create write (`wx`), which behaves identically on Windows and POSIX, unlike advisory `flock`. If another process already holds the lock, this waits (backoff style mirrors atomicWriteCore's rename retry) for up to `waitMs` before giving up. A lock file whose mtime is older than `staleMs` is treated as abandoned by a holder that crashed without releasing it and is stolen, so one crashed process can never permanently wedge every future caller of this critical section. A lock whose holder is still running (see lockHolderAlive above) is not stolen at staleMs, so a live holder -- even one whose fn() blocks the thread for longer than staleMs -- is never mistaken for a crashed one. Returns `undefined` -- without ever calling `fn` -- if the lock could not be acquired in time. `onContended`, when given, is called just before that return when the cause is another holder outlasting the wait, and not when the lock could not be created at all, so a caller that must never write unlocked can tell "held by someone" from "cannot lock here". Callers whose own persistence must never block forever should treat that as "proceed without the lock" (e.g. fall back to an unprotected write), not as a hard failure. */
export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  opts: { waitMs?: number; staleMs?: number; onContended?: () => void } = {},
): T | undefined {
  const waitMs = opts.waitMs ?? LOCK_WAIT_MS
  const staleMs = opts.staleMs ?? LOCK_STALE_MS
  // Unique per acquisition attempt (not just per process) so release can confirm it still owns the lock file before deleting it -- the same pid+hrtime idiom atomicWriteCore uses for its temp-file name.
  const token = `${process.pid}:${process.hrtime.bigint().toString()}`
  const deadline = Date.now() + waitMs
  let attempt = 0
  let epermSince: number | undefined
  for (;;) {
    try {
      writeFileSync(lockPath, token, { flag: 'wx' })
      break
    } catch (err) {
      // Windows answers a create over a lock file another holder is still deleting with EPERM, not EEXIST, and the file is gone a moment later, so nothing observable separates it from a real permission error. It is retried as contention, but a refusal that lasts LOCK_EPERM_RUN_MS without a break is a real permission error, reported as no lock rather than waited out to the deadline.
      if (process.platform === 'win32' && errnoCode(err) === 'EPERM') {
        epermSince ??= Date.now()
        if (Date.now() >= deadline) {
          opts.onContended?.()
          return undefined
        }
        if (Date.now() - epermSince >= LOCK_EPERM_RUN_MS) return undefined
        sleepSync(lockPollMs(++attempt, waitMs))
        continue
      }
      if (!isEExist(err)) return undefined // can't lock at all (e.g. missing dir); let the caller fall back
      epermSince = undefined
    }
    // Someone else holds it. A holder that crashed without releasing it would otherwise wedge every future caller of this critical section forever, so a lock file older than staleMs whose holder is no longer running is abandoned and stolen. A holder that is still running keeps its lock however long fn() blocks, up to LOCK_LIVE_HOLDER_MAX_MS.
    let stale: boolean
    try {
      stale = lockAbandoned(lockPath, staleMs)
    } catch (err) {
      // Released between the failed create and this stat: retry the create at once. Any other failure (Windows reports a lock file still being deleted as EPERM) is a lock someone may hold, never one to unlink, because by the time the unlink ran it could remove a lock another process had just created, letting two holders in.
      if (errnoCode(err) === 'ENOENT') continue
      stale = false
    }
    if (stale && stealAbandoned(lockPath, staleMs)) continue // no sleep: the lock is gone, so the next create is new information
    if (Date.now() >= deadline) {
      opts.onContended?.()
      return undefined
    }
    sleepSync(lockPollMs(++attempt, waitMs))
  }
  try {
    return fn()
  } finally {
    // Only remove the lock if it still carries our own token: if a stall let a waiter decide this lock was abandoned and steal it, that waiter's lock is now the live one and must not be deleted out from under it.
    try {
      if (readFileSync(lockPath, 'utf8') === token) unlinkSync(lockPath)
    } catch {
      // best-effort: release is advisory, a missing/unreadable lock file is not an error
    }
  }
}

/** Strip leading/trailing whitespace and lowercase (matches util.py strip_lower). */
export function stripLower(s: string): string {
  return s.trim().toLowerCase()
}

/** Sanitize an arbitrary id/string into a filesystem-safe stem: every character outside `[A-Za-z0-9_-]` becomes `_`, then the result is capped to `maxLen` chars (omit for no cap). Pass `fallback` to substitute a non-empty default when sanitization yields an empty string (e.g. an id made entirely of disallowed characters); omitted, an empty result is returned as-is. Shared by every call site that turns a session/content id into a safe directory or file name (compact.ts, snapshots.ts, session_store.ts, disk_cache.ts, doc_compact.ts) so the character class stays in exactly one place. */
export function sanitizeIdForFilename(id: string, maxLen?: number, fallback?: string): string {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, maxLen)
  return safe.length > 0 ? safe : (fallback ?? safe)
}

/** Rounds a byte count to the nearest whole kilobyte, for size labels in hints/messages. */
export function toKB(bytes: number): number {
  return Math.round(bytes / 1024)
}

/** Compiles a `--grep` pattern into a predicate, following the convention every existing `--grep` flag already uses: treat it as a regex, and fall back to a literal substring match when it does not compile. An agent that writes `--grep "config("` means the text, not a syntax error, and erroring there would cost a round trip to learn nothing useful. Case-sensitive, matching the other `--grep` flags -- callers wanting otherwise pass an inline `(?i)`-style alternation or a broader pattern. A pattern that would stall the process takes the same fallback, for the same reason and by the same route: this returns a predicate and has no channel to report a problem through, and a substring match is both safe and closer to what the caller meant than a hang. `compileGuardedRegex` decides that; see `regex_guard.ts` for why a shape check alone does not. */
export function compileGrepMatcher(pattern: string): (candidate: string) => boolean {
  const guarded = compileGuardedRegex(pattern)
  if (!guarded.ok) return (candidate) => candidate.includes(pattern)
  const re = guarded.re
  return (candidate) => re.test(candidate)
}

/** `3 references` / `1 reference` -- a count and a noun that agrees with it. Trivial, but the agreement was getting dropped: `refs --exclude-tests` rendered `1 references` because five call sites interpolated `${results.length} references` directly, and a test pinned that output as correct. Reach for this instead of interpolating a bare noun after a count. */
export function countNoun(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

/** The parenthetical every `--exclude-tests` surface appends when the flag hid something, e.g. `3 in test files hidden by --exclude-tests`. Shared rather than interpolated per call site because the noun has to agree with the count and it previously did not: fourteen call sites across refs/callers/dead/call-chain/impact/semantic each hard-coded the plural, so hiding a single reference reported "1 in test files hidden" -- which reads as a bug in the tool rather than as a report about the store, and one hidden ref is the most common way to reach this notice at all. Same reasoning as grepFilteredToEmptyNotice in filter_notice.ts. */
export function excludeTestsHiddenNote(count: number): string {
  return `${count} in test ${count === 1 ? 'file' : 'files'} hidden by --exclude-tests`
}

/** Count the lines of content actually present in a string or UTF-8 byte buffer without allocating a split array. A trailing newline terminates the last line; it does not start a phantom one. */
export function countContentLines(content: string | Uint8Array): number {
  if (content.length === 0) return 0
  let newlines = 0
  if (typeof content === 'string') {
    for (let i = 0; i < content.length; i++) {
      if (content.charCodeAt(i) === 10) newlines++
    }
    return content.charCodeAt(content.length - 1) === 10 ? newlines : newlines + 1
  }
  for (let i = 0; i < content.length; i++) {
    if (content[i] === 10) newlines++
  }
  return content[content.length - 1] === 10 ? newlines : newlines + 1
}

/** Appends every item of `items` to `target`, the way `target.push(...items)` reads but without passing the items as call arguments. The spread form is a function call with one argument per item, so it fails with `RangeError: Maximum call stack size exceeded` somewhere around 125,000 items -- a limit on the engine's call stack, not on memory, and low enough to be reached by ordinary files. A 5 MB JSON array, a 300,000-element XML document and a long Word document each crashed a command that exists to read exactly those files without loading them whole. Use this wherever the number of items comes from a file rather than from a fixed-size slice. */
export function pushAll<T>(target: T[], items: Iterable<T>): void {
  for (const item of items) target.push(item)
}

/** Escapes regex metacharacters so a string is safely embeddable inside a `new RegExp(...)` pattern and matches only itself. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Strips everything from the first `?` onward, so a signed or tokenized URL can't leak its access material (SAS tokens, share signatures) into stderr and from there into model context via an error message. String truncation rather than `new URL().origin` on purpose: the callers that need this most are the ones reporting a URL that failed to parse at all, where no URL object is available. Does not redact credentials in the userinfo or fragment parts. */
export function redactUrlQuery(raw: string): string {
  const q = raw.indexOf('?')
  return q === -1 ? raw : raw.slice(0, q)
}

/** Basename of a path, mirroring Python's os.path.basename for convenience. */
export function basename(p: string): string {
  return path.basename(p)
}

/** Swap `filePath`'s extension for `format` (e.g. `'jpeg'` -> `.jpg`, `'webp'` -> `.webp`), preserving its directory and basename. Used after `shrinkImage()` re-encodes a capture to a different container format, so the extension actually reflects the bytes written -- writing JPEG bytes under a caller-requested `.png` path would otherwise silently mislabel the file. */
export function withExtension(filePath: string, format: string): string {
  const ext = format === 'jpeg' ? '.jpg' : `.${format}`
  const dir = path.dirname(filePath)
  const base = path.basename(filePath, path.extname(filePath))
  return path.join(dir, `${base}${ext}`)
}

/** Ensure text ends with a newline; no-op if already present. Extracted from 5 call sites. */
export function ensureNewline(text: string): string {
  return text.endsWith('\n') ? text : text + '\n'
}

/** Extract readable message string from unknown error type. Extracted from 6 call sites. */
export function extractErrorMessage(err: unknown, fallback: string = ''): string {
  return err instanceof Error ? err.message : (fallback || String(err))
}

// Parses a numeric CLI flag value, rejecting anything but an exact integer literal (optional leading minus, followed by digits) instead of letting a bare Number.parseInt/parseFloat accept trailing garbage ("30x" -> 30) or exponential notation ("1e3" -> 1). Mirrors cli.ts's requireInt/requireNonNegativeInt/requirePositiveInt for command modules cli.ts itself imports (config_commands.ts, cache_session_commands.ts) — those can't import cli.ts back without a circular dependency, so this shared, dependency-free copy lives in util.ts instead.
export function requireStrictInt(flag: string, raw: string): number {
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`${flag} must be a number, got: ${echoedValue(raw)}`)
  }
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n)) {
    throw new Error(`${flag} must be a number, got: ${echoedValue(raw)}`)
  }
  return n
}

/** Same as {@link requireStrictInt}, plus a sign check: rejects a strictly-negative value. */
export function requireNonNegativeStrictInt(flag: string, raw: string): number {
  const n = requireStrictInt(flag, raw)
  if (n < 0) {
    throw new Error(`${flag} must be a non-negative number, got: ${echoedValue(raw)}`)
  }
  return n
}

/** Same as {@link requireStrictInt}, plus a sign check: rejects zero or a negative value. */
export function requirePositiveStrictInt(flag: string, raw: string): number {
  const n = requireStrictInt(flag, raw)
  if (n <= 0) {
    throw new Error(`${flag} must be a positive number, got: ${echoedValue(raw)}`)
  }
  return n
}

/** Check if a line is a code fence delimiter (``` or ~~~). Extracted from 7 call sites in skill_cache.ts. */
export function isCodeFenceDelimiter(line: string): boolean {
  const s = line.trim()
  return s.startsWith('```') || s.startsWith('~~~')
}

/** Right-pad `s` with spaces to width `n` (no-op if already at/over width). Extracted from byte-identical private copies in cache_session_commands.ts, cli_hint_stats.ts, cli_recall.ts. */
export function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length)
}

/** Normalize path and convert backslashes to forward slashes. Extracted from 3 call sites in compact.ts. */
export function normalizePathForwardSlash(p: string, toLowerCase?: boolean): string {
  let result = normalizePath(p).replace(/\\/g, '/')
  if (toLowerCase) result = result.toLowerCase()
  return result
}

/** Slice `str` at `endIndex` without splitting a UTF-16 surrogate pair -- if the code unit at `endIndex` is a low surrogate (0xDC00-0xDFFF), back up one so the high surrogate stays with it. Extracted from byte-identical private copies in bash_compress.ts and overflow_guard.ts. */
export function safeSlice(str: string, endIndex: number): string {
  let idx = endIndex
  if (idx > 0 && idx < str.length) {
    const codeUnit = str.charCodeAt(idx)
    if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      idx--
    }
  }
  return str.slice(0, idx)
}

/** What a rule of {@link TEST_PATH_RULES} looks for in a path: a `dir` segment, a segment starting with `prefix`, `contains` anywhere, the path ending in `suffix`, or a last segment equal to `name`. */
export type TestPathRuleKind = 'dir' | 'prefix' | 'contains' | 'suffix' | 'name'

/** `narrowExts` is the narrower reading ({@link isTestOnlyPathRule}): the rule counts only in the last segment, which must end in one of these extensions, so `go_test.ts` and `test_runners.ts` stay product code. */
export interface TestPathRule {
  readonly kind: TestPathRuleKind
  readonly text: string
  readonly narrowExts?: readonly string[]
}

/** The one list of what a test file is, lower case. isTestFile, the SQL filters ({@link testPathSqlCondition}) and answer_router's isTestOnlyPath all read it, so none can drift from the others. */
export const TEST_PATH_RULES: readonly TestPathRule[] = [
  { kind: 'dir', text: 'test' },
  { kind: 'dir', text: 'tests' },
  { kind: 'dir', text: '__tests__' },
  { kind: 'dir', text: 'spec' },
  { kind: 'contains', text: '.test.' },
  { kind: 'contains', text: '.spec.' },
  { kind: 'contains', text: '_test.', narrowExts: ['go', 'py'] },
  { kind: 'prefix', text: 'test_', narrowExts: ['py'] },
  { kind: 'suffix', text: '_spec.rb' },
  { kind: 'name', text: 'tests.py' },
]

/** A path as the rules read it: forward slashes, lower case, one leading slash so a first segment matches like any other. */
function testPathKey(p: string): string {
  return `/${p.replaceAll('\\', '/').toLowerCase()}`
}

function matchesTestPathRule(rule: TestPathRule, key: string, narrow: boolean): boolean {
  if (narrow && rule.narrowExts !== undefined) {
    const base = key.slice(key.lastIndexOf('/') + 1)
    const exts = rule.narrowExts
    if (rule.kind === 'prefix') return base.startsWith(rule.text) && exts.some((e) => base.endsWith(`.${e}`))
    return exts.some((e) => base.endsWith(`${rule.text}${e}`))
  }
  switch (rule.kind) {
    case 'dir': return key.includes(`/${rule.text}/`)
    case 'prefix': return key.includes(`/${rule.text}`)
    case 'contains': return key.includes(rule.text)
    case 'suffix': return key.endsWith(rule.text)
    case 'name': return key.endsWith(`/${rule.text}`)
  }
}

/** Return true when a path looks like a test file: a test/, tests/, __tests__/ or spec/ folder, a `.test.`, `.spec.` or `_test.` name, a `test_` prefix, `_spec.rb` or `tests.py`. Moved here from graph_commands.ts (re-exported there) so other file-walk consumers (repomap, baseline) can share the same heuristic without a circular import. */
export function isTestFile(p: string): boolean {
  const key = testPathKey(p)
  return TEST_PATH_RULES.some((r) => matchesTestPathRule(r, key, false))
}

/** The narrower reading for a claim that a definition lives only in tests: same list, but `_test.` counts only for Go and Python and `test_` only for Python. */
export function isTestOnlyPathRule(p: string): boolean {
  const key = testPathKey(p)
  return TEST_PATH_RULES.some((r) => matchesTestPathRule(r, key, true))
}

/** True when `filePath` lives under any of `blockedRoots` (each an absolute path prefix set via `token-goat project exclude`). Comparison resolves and case-folds both sides (see normalizePath/foldPath) so a Windows drive-letter or separator difference cannot let a blocked file slip through, and respects path boundaries so a blocked root of `foo` does not also match a sibling directory named `foo-bar`. */
export function isUnderBlockedRoot(filePath: string, blockedRoots: readonly string[]): boolean {
  if (blockedRoots.length === 0) return false
  const target = foldPath(normalizePath(path.resolve(filePath)))
  for (const root of blockedRoots) {
    if (!root) continue
    const normRoot = foldPath(normalizePath(path.resolve(root)))
    if (target === normRoot) return true
    const boundary = normRoot.endsWith('/') ? normRoot : `${normRoot}/`
    if (target.startsWith(boundary)) return true
  }
  return false
}

const QUIET_HOURS_RE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/

/** True when `now` (local time) falls inside the `"HH:MM-HH:MM"` window described by `spec` (24h clock). An empty `spec` or one that doesn't parse means quiet hours are disabled -- always false. A window whose end is earlier than or equal to its start (e.g. `"22:00-06:00"`) wraps past midnight. */
export function isWithinQuietHours(spec: string, now: Date = new Date()): boolean {
  const m = QUIET_HOURS_RE.exec(spec)
  if (!m) return false

  const startMin = Number(m[1]) * 60 + Number(m[2])
  const endMin = Number(m[3]) * 60 + Number(m[4])
  const nowMin = now.getHours() * 60 + now.getMinutes()

  if (startMin === endMin) return false
  if (startMin < endMin) return nowMin >= startMin && nowMin < endMin
  return nowMin >= startMin || nowMin < endMin
}

/** Build a hook command line that invokes the shim via `process.execPath` directly rather than relying on PATH/cmd.exe resolution (root cause of a real fail-closed deny-all class of bugs on both Codex and Copilot CLI when `node` wasn't on the spawned hook's PATH). `entryPath` (process.argv[1], the token-goat entry point that ran this install) is baked in as a trailing arg so the shim's own inner `token-goat hook <event>` call can invoke it directly too, instead of depending on PATH for that inner call as well. Omitted when unavailable (should never happen under a real `node <script>` invocation) rather than baking in something wrong; the shim's inner call falls back to its old PATH-based lookup. */
export function hookCommandFor(scriptPath: string, event: string): string {
  const entryPath = installEntryPath()
  const entryArg = entryPath ? ` ${quoteShellPath(entryPath)}` : ''
  return `${quoteShellPath(process.execPath)} ${quoteShellPath(scriptPath)} ${event}${entryArg}`
}

/** hookCommandFor's exec-form parts, for a harness whose hook schema accepts an `args` array alongside `command` (Claude Code >= 2.1.139): the harness spawns `command` directly with that argv, so nothing needs shell-quoting and no shell process sits in front of every hook call. */
export function hookExecPartsFor(scriptPath: string, event: string): { command: string; args: string[] } {
  const script = plainWindowsPath(scriptPath)
  const entryPath = installEntryPath()
  return { command: installNodePath(), args: entryPath ? [script, event, entryPath] : [script, event] }
}

/** hookCommandFor's PowerShell form: the same shape, single-quoted so PowerShell cannot expand a `$` in any embedded path. */
export function hookPowershellCommand(scriptPath: string, event: string): string {
  const entryPath = installEntryPath()
  const entryArg = entryPath ? ` ${quotePowershellPath(entryPath)}` : ''
  return `${quotePowershellPath(process.execPath)} ${quotePowershellPath(scriptPath)} ${event}${entryArg}`
}
