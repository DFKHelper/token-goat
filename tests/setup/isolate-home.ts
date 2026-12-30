/** Global test setup: redirect token-goat's cross-process home AND platform data dir to per-worker temp dirs, so tests never touch — or contend on — the developer's real filesystem. Two separate stores must be isolated: - TOKEN_GOAT_HOME (else `~/.token-goat`) backs the bash-output, web-output, and session JSON caches. - LOCALAPPDATA (Windows) / XDG_DATA_HOME (Linux) resolve DATA_DIR, which holds global.db (the symbol index) and config.toml. Without isolating it, any test that indexes writes token-goat's own symbols into the developer's real global.db AND races the live worker daemon writing to that same file every 2 s — a nondeterministic "database is locked" failure that passes on CI (no daemon, fresh checkout) but flakes locally. Per-worker isolation makes every local run match CI's fresh-data-dir condition. Both are pinned to this worker's PID so parallel test forks never share a DB. A test that sets TOKEN_GOAT_HOME in its own beforeEach still wins; subprocess tests that pass an explicit LOCALAPPDATA/XDG_DATA_HOME in the child env also win, because that key overrides the inherited one. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { scrubRepoLocalGitEnv } from '../helpers/git-env.js'
import { installGitNoFsmonitor } from '../helpers/git-no-fsmonitor.js'
import { scrubClaudeSessionEnv, scrubCopilotEnv } from '../helpers/harness-env.js'
import { scrubTokenGoatUserEnv } from '../helpers/token-goat-env.js'
import { TEST_WORKER_IDLE_EXIT_MS } from './resident-backstop.js'

// Test workers run at low priority so test execution never monopolizes CPU or overloads the system.
try {
  os.setPriority(os.constants.priority.PRIORITY_LOW)
} catch {
  // best-effort
}

// The Read fold answers "tree-sitter unavailable" until the parse chunk is loaded, as a hook start leaves it; a test that calls the sync fold directly gets the loaded answer, which is what the eager import gave. (HAND-DERIVED: the hook-side load path has its own tests.)
await (await import('../../src/tree_sitter_fold.js')).loadTreeSitterFold()

// Unique per TEST FILE, not per worker process. setupFiles runs once per test file, but `pool: 'forks'` REUSES a fork across many files, so keying these dirs on process.pid alone handed consecutive files in the same fork one shared global.db. That is cross-file state leakage, not contention: which files land in which fork varies run to run, so different files failed each run and every one passed in isolation. Reproduced deterministically by running `db.test.ts` then `cli_note.test.ts` in a single fork -- the notes db.test.ts left behind made cli_note's `not.toContain('[STALE]')` fail. A per-file suffix restores the isolation this file's docblock already claimed.
const workerScope = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

// A TOKEN_GOAT_HOME inherited from the ENVIRONMENT (a developer or CI exporting one) must still win. A TOKEN_GOAT_HOME left in process.env by a PREVIOUS test file in this same reused fork must not -- that is the leak. The sentinel distinguishes the two, which a bare presence check cannot. Both directories below used to be created straight in os.tmpdir() and removed from a process.on("exit") handler. Vitest kills its workers instead of letting them exit, so that handler almost never fires and they accumulated without bound -- 946,101 of the 1,407,592 entries in this machine's %TEMP% were these two prefixes. globalSetup (build-bundle.ts) now creates one root per run and deletes it from the main process, which does exit normally, so anything left behind here goes with it. The exit handlers stay: when they do fire they keep the run root small while the run is still going.
function runRoot(): string {
  return process.env['TG_TEST_RUN_ROOT'] ?? os.tmpdir()
}

// Point the process-wide temp dir at that same run root. tests/ has ~981 `os.tmpdir()` call sites across 272 files, and every one that mkdtemps a fixture dir used to leave it in the real %TEMP% forever: vitest kills its workers, so per-test `process.on('exit')` cleanup almost never fires. One full suite run leaked ~375 entries that way, and the accumulated backlog is not a cosmetic problem -- at 1.45M entries NTFS directory-lock contention made every `mkdtemp` in %TEMP% cost 170 ms instead of 0 ms, which took the suite from 66 s to 378 s and timed out a test doing nothing but two synchronous calls.
//
// Node re-reads TEMP/TMP/TMPDIR on each `os.tmpdir()` call rather than caching, so pinning them here moves all 981 sites under the directory globalSetup already deletes on teardown, with no call-site changes. It also covers the ~975 CLI child processes, which inherit this env, and any temp a dependency creates on its own. Only set when there IS a run root: without one `runRoot()` returns `os.tmpdir()` and this would be a self-assignment.
if (process.env['TG_TEST_RUN_ROOT']) {
  const tmpRoot = runRoot()
  process.env['TEMP'] = tmpRoot
  process.env['TMP'] = tmpRoot
  process.env['TMPDIR'] = tmpRoot
}

if (process.env['TG_TEST_HOME_MANAGED'] === '1') {
  delete process.env['TOKEN_GOAT_HOME']
}
if (!process.env['TOKEN_GOAT_HOME']) {
  process.env['TG_TEST_HOME_MANAGED'] = '1'
  const dir = path.join(runRoot(), `tg-test-home-${workerScope}`)
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    // best-effort
  }
  process.env['TOKEN_GOAT_HOME'] = dir
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  })
}

// Data-dir isolation is unconditional: the system LOCALAPPDATA is always set on Windows, so a presence guard would never isolate it and tests would keep hitting the real global.db. Point both platform env vars at a per-worker temp dir before any token-goat module caches DATA_DIR (setupFiles run before the test module graph imports constants.ts, so the cached value picks this up). Chrome refuses to start when HOME/USERPROFILE/LOCALAPPDATA point at the sandbox below (it cannot set up its user-data/crashpad dirs), so the real values are stashed under TG_REAL_* for the one test that must launch a real browser (screenshot_redirect_ssrf) to restore around its launch and put back afterwards. Nothing else should read these.
for (const key of ['LOCALAPPDATA', 'XDG_DATA_HOME', 'APPDATA', 'XDG_CONFIG_HOME', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'] as const) {
  const real = process.env[key]
  if (real !== undefined && !process.env[`TG_REAL_${key}`]) process.env[`TG_REAL_${key}`] = real
}

// CLAUDE_CONFIG_DIR is Claude Code's own config-home override and it OUTRANKS the HOME/USERPROFILE redirection below, so an inherited one reopens exactly the escape that redirecting HOME closed -- for the installer's writes, not only for reads. Deleted rather than pointed at the sandbox because the suite's ~40 home-overriding tests build their expectations as `<their own fake home>/.claude`, which only holds while this variable is unset; the fallback through HOME is what keeps them isolated. A test that wants to exercise the variable assigns it itself, after this file runs, and still wins. A host RIPGREP_CONFIG_PATH makes the directory Grep answer pass through, so scope rows would read it.
delete process.env['RIPGREP_CONFIG_PATH']
delete process.env['CLAUDE_CONFIG_DIR']
// CLAUDE_PROJECT_DIR anchors rewrite_permission.ts's settings walk, and a suite started from a Claude Code hook inherits the developer's own project, so it is deleted too; a test that wants it sets its own.
delete process.env['CLAUDE_PROJECT_DIR']
// CODEX_HOME points rewrite_permission.ts at Codex's rules files, and an inherited one would hand spawned bundles the developer's own rules; a test that wants it sets its own.
delete process.env['CODEX_HOME']
// GEMINI_CLI_HOME, QWEN_HOME, PI_CODING_AGENT_DIR, OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH replace those hosts' config roots, and an inherited one would aim the bridge at the developer's own tree; a test that wants one sets its own.
delete process.env['GEMINI_CLI_HOME']
delete process.env['QWEN_HOME']
delete process.env['PI_CODING_AGENT_DIR']
delete process.env['OPENCLAW_STATE_DIR']
delete process.env['OPENCLAW_CONFIG_PATH']
// COPILOT_HOME replaces Copilot CLI's user root, and an inherited one would point hook and instruction reads at the developer's own tree; a test that wants it sets its own.
delete process.env['COPILOT_HOME']
// COPILOT_CACHE_HOME replaces Copilot CLI's cache root, and an inherited one would read the developer's MCP tool-definition cache; a test that wants it sets its own.
delete process.env['COPILOT_CACHE_HOME']
// Copilot CLI exports additional session and behavior variables (for example COPILOT_AGENT_SESSION_ID and COPILOT_CLI); none should make a test depend on its parent shell.
scrubCopilotEnv(process.env)
// KIMI_CODE_HOME replaces Kimi Code's data root, and an inherited one would install the bridge into the developer's own Kimi tree; a test that wants it sets its own.
delete process.env['KIMI_CODE_HOME']
// XDG_CACHE_HOME replaces the cache root Copilot CLI uses on Linux, and an inherited one would read the developer's MCP tool-definition cache; a test that wants it sets its own.
delete process.env['XDG_CACHE_HOME']
// HERMES_HOME makes detectHarness() report Hermes, and an inherited one would change the harness a test sees; a test that wants it sets its own.
delete process.env['HERMES_HOME']
// A suite run from a Claude Code Bash call inherits the session: CLAUDE_PID sends the hidden-rule check to the developer's own claude command line, CLAUDE_CODE_ENTRYPOINT decides whether it trusts the host, the session id keys its cache, and doctor's probe reads the rest as Claude Code signals; CI has none of them, so they are deleted and a test that wants one sets its own.
scrubClaudeSessionEnv(process.env)

const dataHome = path.join(runRoot(), `tg-test-data-${workerScope}`)
try {
  fs.mkdirSync(dataHome, { recursive: true })
} catch {
  // best-effort
}
process.env['LOCALAPPDATA'] = dataHome
process.env['XDG_DATA_HOME'] = dataHome
// APPDATA and XDG_CONFIG_HOME are the CONFIG-roots, and redirecting only the DATA-roots above left a live hole in exactly the tests most able to do damage with it. Three bridges read `process.env['APPDATA']` directly on Windows -- vscode_install, zed_install, opencode_install -- so an install probe spawned by a test wrote `%APPDATA%\Zed\settings.json` and `%APPDATA%\Zed\token-goat-mcp.cmd` into the developer's REAL user profile; that was hit for real during an audit, reverted by hand. The read direction is the subtler half and is why this belongs here rather than in one guard: `install --vscode -p`'s clean control calls `otherScopeHasManagedServer`, which reads the real `%APPDATA%\Code\User\mcp.json`. That file happens not to exist on this machine, so the suite is green -- but on a machine where token-goat IS registered in VS Code user scope the control throws and the guard fails for environmental reasons having nothing to do with the code. Redirected here, once, so every test file and every child process that inherits this env gets it rather than each spawner remembering.
process.env['APPDATA'] = dataHome
process.env['XDG_CONFIG_HOME'] = dataHome
// macOS ignores LOCALAPPDATA/XDG_DATA_HOME and derives Application Support from HOME, so HOME has to be redirected there for DATA_DIR to land in the sandbox at all.
//
// It is redirected on every platform, not just darwin, because HOME/USERPROFILE is also what `os.homedir()` reads -- and code paths that call it directly (waste's transcript fallback to `~/.claude/projects`, bootstrap-audit, the bridge installers, context-stats' CLAUDE.md walk) escaped the sandbox entirely on Windows and Linux while LOCALAPPDATA/XDG_DATA_HOME were redirected. That gap produced a real intermittent failure: the `waste --top` cases read the developer's own live Claude Code session transcript (76 MB and growing during a dogfooding session), spending ~7s per call parsing it, which blew the test timeout under full-suite contention. Sandboxing HOME everywhere closes the class, not just that one instance.
process.env['HOME'] = dataHome
process.env['USERPROFILE'] = dataHome
process.on('exit', () => {
  try {
    fs.rmSync(dataHome, { recursive: true, force: true })
  } catch {
    // best-effort
  }
})

// `git commit --only <paths>` (and `git commit -- <pathspec>`) does not use the real index: it builds a temporary one holding HEAD plus the named paths and points GIT_INDEX_FILE at it for the duration, hooks included. The pre-commit guard suite inherits that variable, and every git invocation in this process then answers for a truncated repository instead of the real one. Two distinct failures follow, and the suite is the only place either can be fixed once: an enumeration reads a subset (tests/helpers/tracked-files.ts deletes the variable itself for that reason, so a guard is correct even when run outside this setup), and -- worse -- a test that builds its own throwaway repo runs `git add` against git's in-flight commit index, so its fixture paths are written INTO the commit being prepared. Measured on this repo: `git add f1.ts` in a scratch repo took the shared index from 1519 entries to 1520, and the guards then failed with `ENOENT ... C:\Projects\token-goat\f1.ts`.
//
// A commit made from a linked worktree is worse: git also exports `GIT_DIR`, as that worktree's absolute gitdir, so a scratch-repo test's `git init` reinitializes the real repository instead of creating one in its temp directory. Measured on one pre-commit guard run in a worktree: nine fixture commits landed on the worktree's branch, its index was replaced by fixture files, the shared `.git/config` took the fixtures' `user.name`/`user.email`, and `core.bare = true` left the main checkout refusing every work-tree command. So every variable git itself lists as repository-local goes, not the one that was first seen to leak.
//
// Deleting them is not an escape hatch: nothing is skipped and no assertion is relaxed. It makes every git call in the suite find its repository from its own working directory and read that repository's real index, which is the question the guards mean to ask, and it stops the suite mutating the repository git is about to commit to.
scrubRepoLocalGitEnv(process.env)

// Every git a test starts runs with core.fsmonitor=false in its environment (tests/helpers/git-no-fsmonitor.ts), so a host that enables fsmonitor globally does not start one daemon per fixture repository.
installGitNoFsmonitor()

// A token-goat setting exported in the launching shell reaches the product under test the same way: with bash output compression switched off in the shell to read raw output, three guards failed locally that pass in CI. So every token-goat variable goes except the ones tooling sets on purpose (tests/helpers/token-goat-env.ts), and it goes before the pins below, which also clears what an earlier file left in a reused fork.
scrubTokenGoatUserEnv(process.env)
// Offline by default: a test that reaches the network by accident fails with "Offline mode is on" instead of passing on a fast connection. An inherited value wins; a test that needs a fetch sets its own off value.
if (!process.env['TOKEN_GOAT_OFFLINE']) {
  process.env['TOKEN_GOAT_OFFLINE'] = '1'
}

// Embeddings generation (indexing.embeddings_enabled) defaults to true in production so a real `token-goat index` populates chunks/chunk_vectors for `token-goat semantic` out of the box, but that means every test in this suite that touches indexFileSync/cmdIndex/the worker drain would otherwise load a real transformer model and run real inference on every index call - slow, and a hard network dependency on a machine without the model already cached (e.g. a fresh CI checkout). Force it off by default for the whole suite, exactly like TOKEN_GOAT_HOME above: a test that sets this env var itself (e.g. the embeddings-in-index regression tests, which additionally gate on the real optional deps being available) still wins, because that assignment runs after this file's setup.
if (!process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']) {
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'false'
}

// Pin the two env vars that used to live only in the local pre-push hook (.lefthook-scripts/run-test.sh / wsl-test.sh), so a green local pre-push and a green CI run mean the same thing. Same "a test that sets its own value wins" pattern as TOKEN_GOAT_HOME/TOKEN_GOAT_EMBEDDINGS_ENABLED above: these are only defaults, applied before the test module graph imports anything that reads them.
if (!process.env['TOKEN_GOAT_NO_WORKER_SPAWN']) {
  process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = '1'
}
// A worker daemon a test starts has to leave on its own when the run is killed before any afterEach runs, and every spawn here inherits this environment (tgIsolatedEnv and the per-file builders spread process.env). A test that sets its own value wins, as for the variables above.
if (!process.env['TG_WORKER_IDLE_EXIT_MS']) {
  process.env['TG_WORKER_IDLE_EXIT_MS'] = String(TEST_WORKER_IDLE_EXIT_MS)
}
// Every install test runs with its cwd inside this repository, and install queues the project it runs in for a first index (src/install_index.ts). Unpinned, each of those tests would sweep this whole repository onto the dirty queue of its sandboxed data dir: slow, and a side effect none of them is about. tests/install_index.test.ts deletes this to exercise the shipped default.
if (!process.env['TOKEN_GOAT_INSTALL_INDEX']) {
  process.env['TOKEN_GOAT_INSTALL_INDEX'] = '0'
}
if (!process.env['TOKEN_GOAT_HARNESS_OVERRIDE']) {
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
}
// The harness is pinned to claudecode above, which switches the MCP tools off (src/mcp_jsonrpc.ts); this documented opt-out keeps them on for every MCP test, and the tests of the hooks gate itself unset it. Assigned unconditionally so a shell that exports 0 cannot switch the tools off for the whole suite.
process.env['TOKEN_GOAT_MCP_WITH_HOOKS'] = '1'
// A resident hook server started from a test would outlive the test file that started it. Tests that exercise one set this themselves.
if (!process.env['TOKEN_GOAT_HOOK_SERVER']) {
  process.env['TOKEN_GOAT_HOOK_SERVER'] = '0'
}
// An install run by a spawned bundle would otherwise wire the native hook client whenever dist/native holds a binary, so the hook commands a test sees would depend on whether `npm run build:native` has run. Tests of the native form delete this and so run the shipping default.
if (!process.env['TOKEN_GOAT_NATIVE_HOOKS']) {
  process.env['TOKEN_GOAT_NATIVE_HOOKS'] = '0'
}
// Install bakes argv[1] into hook commands; vitest's is its worker, so pin the installed-style copy.
if (process.env['TG_TEST_ENTRY']) process.argv[1] = process.env['TG_TEST_ENTRY']
// src/rewrite_permission.ts reads Claude Code's settings from the machine's managed policy and from every `.claude` directory above a hook's cwd, which for an event with no cwd is this repository. A developer's own untracked `.claude/settings.local.json` here then decided whether an in-process test saw a rewrite. In-process reads are confined to the run root, where every fixture lives; spawned bundles do not inherit this and pass their own cwd.
const permissionRoot = path.resolve(runRoot())
// The predicate lives in permission-source-filter.cjs so the in-process hook and the preload given to spawned node processes cannot diverge (tests/guards/permission_filter_single_predicate.test.ts).
const permissionFilter = createRequire(import.meta.url)('./permission-source-filter.cjs') as { install: (root: string) => void }
permissionFilter.install(permissionRoot)
// A spawned bundle reads the machine policy through two serial reg.exe calls that fail closed after 5 s, which a loaded machine crosses and then drops the hint the test expects; the preload gives it the same filter, which skips the registry. Existing NODE_OPTIONS are kept, and the path is quoted for a run root with spaces.
process.env['TG_TEST_PERMISSION_ROOT'] = permissionRoot
const preload = `--require "${fileURLToPath(new URL('./permission-source-filter.cjs', import.meta.url)).replaceAll('\\', '/')}"`
if (!(process.env['NODE_OPTIONS'] ?? '').includes(preload)) {
  process.env['NODE_OPTIONS'] = [process.env['NODE_OPTIONS'], preload].filter(Boolean).join(' ')
}
