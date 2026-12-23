/** `prepare` hook: wire up lefthook's git hooks for a development checkout. Runs `lefthook install` when lefthook is actually present, and skips quietly when it isn't. The skip matters because npm runs `prepare` for more than the dev-checkout case it was added for. `npm install -g .` runs it in a context without this project's node_modules/.bin on PATH, so a bare `lefthook install` dies with "'lefthook' is not recognized" and fails the global install that CLAUDE.md prescribes as the dogfood step for every CLI/hook change. Installing token-goat as a dependency has the same shape: no devDependencies, and no git repo to hook. Skipping is deliberately conditioned on lefthook being *absent*, not on the command failing. A developer whose `lefthook install` genuinely breaks still gets a hard error, because these hooks were decorative once already -- configured in lefthook.yml but never installed, so every guard in it silently did nothing -- and swallowing failures here is how that recurs. */
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

/** Absolute path to the lefthook CLI shim, or null when lefthook isn't installed here. Looks for npm's own `.bin` shim rather than resolving the package, because the shim is what npm creates for a devDependency and it is the exact thing missing in the contexts we skip. `.cmd` first: on Windows the extensionless file is a shell script Node can't spawn directly. */
function findLefthookBin(startDir) {
  const binDir = path.join(startDir, 'node_modules', '.bin')
  for (const name of ['lefthook.cmd', 'lefthook']) {
    const candidate = path.join(binDir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

// The deadline in ms for one hook step: the env override when it is a positive integer, else the default.
function deadlineMs(name, fallbackMs) {
  const ms = Number(process.env[name])
  return Number.isInteger(ms) && ms > 0 ? ms : fallbackMs
}

// Is `dir` a linked worktree (hooks shared with the main checkout)? `linked: null`: git failed or timed out.
function isLinkedWorktree(dir) {
  const timeoutMs = deadlineMs('TG_INSTALL_GIT_HOOKS_GIT_TIMEOUT_MS', 10_000)
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  })
  if (r.error) {
    const reason = r.error.code === 'ETIMEDOUT'
      ? `git rev-parse did not answer within ${timeoutMs} ms`
      : `git rev-parse did not start: ${r.error.message}`
    return { linked: null, reason }
  }
  if (r.status !== 0) {
    const detail = r.stderr.trim().split('\n')[0] || 'no stderr output'
    return { linked: null, reason: `git rev-parse exited ${r.status ?? r.signal}: ${detail}` }
  }
  const [gitDir, commonDir] = r.stdout.split('\n')
  return { linked: path.resolve(gitDir) !== path.resolve(commonDir) }
}

const USAGE = [
  'Usage: node scripts/install-git-hooks.mjs [-h | --help]',
  'Runs `lefthook install` in a development checkout; npm runs this script as the `prepare` hook.',
  'Options:',
  '  -h, --help   print this usage and exit without installing hooks',
].join('\n')
// --help and -h print usage and exit before any install step; any other argument is an error.
const argv = process.argv.slice(2)
const unknownArg = argv.find((arg) => arg !== '--help' && arg !== '-h')
if (unknownArg !== undefined) {
  console.error(`install-git-hooks: unknown argument '${unknownArg}'\n${USAGE}`)
  process.exit(2)
}
if (argv.length > 0) {
  console.log(USAGE)
  process.exit(0)
}
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bin = findLefthookBin(projectRoot)

if (bin === null) {
  // Not a dev checkout with lefthook installed: a global install, a published-package install, or a pack/prepare temp dir. Nothing to wire up and nothing wrong -- exit 0 so the install works.
  process.exit(0)
}

const probe = isLinkedWorktree(projectRoot)
if (probe.linked === null) {
  console.error(`install-git-hooks: skipped lefthook install: could not tell whether this is a linked worktree (${probe.reason}); run npm run prepare to retry`)
  process.exit(0)
}
if (probe.linked) {
  // Installing from a linked worktree would repoint the shared hooks at this worktree's path.
  console.error('install-git-hooks: skipped lefthook install in a linked worktree (git hooks are shared with the main checkout)')
  process.exit(0)
}

// npm's Windows shim is a .cmd batch file, which Node refuses to spawn without a shell. Quote the path in that case, since `shell: true` re-parses the command string and the path can contain spaces (a checkout under "C:\Program Files", a user profile with a space in the name).
const needsShell = /\.(cmd|bat)$/i.test(bin)
// Signals that end a running lefthook tree before this script exits, so a detached child cannot outlive it.
const ENDING_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

// End the tree rooted at `child`: taskkill /T while the Windows shell is still alive, else the POSIX process group.
function endTree(child) {
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', timeout: 10_000, killSignal: 'SIGKILL' })
    if (r.status !== 0) console.error(`install-git-hooks: taskkill did not end the lefthook tree at pid ${child.pid} (exit ${r.status ?? 'none'})`)
    return
  }
  if (Number.isInteger(child.pid) && child.pid > 1) {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (err) {
      if (err.code !== 'ESRCH') throw err
    }
  }
}

// Run `lefthook install`, ending its whole tree if it outlives `timeoutMs`. Resolves with { timedOut }, { error } or { status, signal }.
function runLefthook(command, shell, timeoutMs) {
  return new Promise((resolve) => {
    let child
    // Armed before spawn, so a signal that lands inside the spawn call still finds the handler and ends the tree.
    const signalHandlers = ENDING_SIGNALS.map((signal) => {
      const handler = () => {
        if (child !== undefined) endTree(child)
        process.exit(1)
      }
      process.on(signal, handler)
      return [signal, handler]
    })
    // Drop the signal handlers once the child is settled, so a finished run leaves no listeners behind.
    const settle = (outcome) => {
      for (const [signal, handler] of signalHandlers) process.off(signal, handler)
      resolve(outcome)
    }
    try {
      // owner: this script; dies when lefthook exits, at the deadline, or on a signal in ENDING_SIGNALS
      child = spawn(command, ['install'], { stdio: 'inherit', shell, detached: process.platform !== 'win32' })
    } catch (error) {
      settle({ error })
      return
    }
    const timer = setTimeout(() => {
      endTree(child)
      settle({ timedOut: true })
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      settle({ error })
    })
    child.on('exit', (status, signal) => {
      clearTimeout(timer)
      settle({ status, signal })
    })
  })
}

const lefthookTimeoutMs = deadlineMs('TG_INSTALL_GIT_HOOKS_LEFTHOOK_TIMEOUT_MS', 60_000)
const outcome = await runLefthook(needsShell ? `"${bin}"` : bin, needsShell, lefthookTimeoutMs)
if (outcome.timedOut) {
  console.error(`install-git-hooks: \`lefthook install\` did not finish within ${lefthookTimeoutMs} ms`)
  process.exit(1)
}
if (outcome.error) {
  console.error(`install-git-hooks: \`lefthook install\` did not start: ${outcome.error.message}`)
  process.exit(1)
}
process.exit(outcome.status ?? 1)
