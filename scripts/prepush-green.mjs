#!/usr/bin/env node
// Reuses a green check or test file when the identical bytes already passed. The key is a git tree id of the working tree made through a temporary index (so unstaged and untracked, non-ignored edits change it), the leg, the platform, the node version, a hash of the installed-dependency record, the env knobs that can change a result and, for the test legs, a hash of dist/. Usage: node scripts/prepush-green.mjs id | run NAME [--leg LEG] -- CMD ARGS... | filter LEG FOCUS_FILE TREE_FILE [--reused-out FILE, which receives the files the filter dropped] | record-files LEG FOCUS_FILE TREE_FILE. PREPUSH_FULL=1 ignores every record; TG_PREPUSH_NO_REUSE=1 neither reads nor writes one. Built-in modules only.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main-module.mjs'

/** The most entries the record file keeps, oldest dropped first. */
export const MAX_ENTRIES = 32
/** The leg the static checks (lint, typecheck, guards) record under, shared by the pre-commit and pre-push tiers. */
export const STATIC_LEG = 'static'
const GUARDS_CHECK = 'guards'
const GUARDS_DIR = 'tests/guards/'
const PACKAGE_JSON = fileURLToPath(new URL('../package.json', import.meta.url))
// Env names whose value can change what a check or test does; PREPUSH_ and TG_PREPUSH_ knobs steer the hook, not the result. PATH, HOME and the like are not keyed.
const ENV_KEYED = /^(?:TG_|TOKEN_GOAT_|NODE_OPTIONS$|NODE_ENV$|CI$|TZ$)/
const ENV_UNKEYED = /^(?:TG_)?PREPUSH_/

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/** @param {Record<string, string | undefined>} env @returns {boolean} true when the record must be ignored for reading (PREPUSH_FULL=1) or entirely (TG_PREPUSH_NO_REUSE=1) */
export function reuseOff(env) {
  return env.PREPUSH_FULL === '1' || env.TG_PREPUSH_NO_REUSE === '1'
}

/** @param {Record<string, string | undefined>} env @returns {boolean} true when no record may be written either */
export function recordOff(env) {
  return env.TG_PREPUSH_NO_REUSE === '1'
}

// Bound for each snapshot git call: mirrors GIT_DEFAULT_TIMEOUT_MS (src/types.ts:60); a test pins the two.
export const SNAPSHOT_TIMEOUT_MS = 30_000
// Bounds the Windows taskkill that ends a snapshot tree; a hung taskkill must not stall the gate.
const TASKKILL_TIMEOUT_MS = 10_000
// limit: wait for a killed git or check to exit; revisit-when: a temp index stays locked after a kill
const KILL_EXIT_WAIT_MS = 2_000
// limit: stdout past this fails the snapshot (never truncated); revisit-when a real listing reaches it
const SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024
const live = new Set()
// A snapshot git left running keeps its clean filter alive, so every live tree is ended on exit.
process.on('exit', endLive)

export function killTree(child) {
  // -0 and -1 name the caller's own group and every process: signal only a real child pid
  if (!(Number.isInteger(child.pid) && child.pid > 1)) return
  if (process.platform === 'win32') {
    // an exited child's pid may name another process by now, so taskkill never targets it
    if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return
    const res = spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: TASKKILL_TIMEOUT_MS, killSignal: 'SIGKILL' })
    // a failed or timed-out taskkill leaves the tree up: end the owned child and close its pipe
    if (res.status !== 0) {
      process.stderr.write(`prepush-green: taskkill failed for pid ${child.pid} (${res.error?.code ?? res.status ?? res.signal}); its children may still run\n`)
      child.kill()
      child.stdout?.destroy()
    }
    return
  }
  // POSIX signals the group: it outlives an exited leader while a member lives
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (err) {
    if (err.code !== 'ESRCH') throw err
  }
}

// Ends each live tree in turn; a tree whose kill throws is named on one stderr line and the rest still end.
function endLive() {
  for (const child of [...live]) {
    live.delete(child)
    try {
      killTree(child)
    } catch (err) {
      process.stderr.write(`prepush-green: pid ${child.pid} could not be ended (${err?.code ?? 'no error code'}); its children may still run\n`)
    }
  }
}
// Ends every owned tree when the gate is interrupted; the returned function removes the handlers.
export function stopOnSignals(exit = process.exit) {
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => {
    const onSignal = () => {
      endLive()
      exit(128 + constants.signals[signal])
    }
    process.on(signal, onSignal)
    return [signal, onSignal]
  })
  return () => {
    for (const [signal, onSignal] of handlers) process.off(signal, onSignal)
  }
}

// Resolves the repo root: null when git fails, times out, or prints nothing; no cwd fallback is used.
export async function repoRoot(cwd, timeoutMs = SNAPSHOT_TIMEOUT_MS) {
  const root = await snapshotGit(cwd, ['rev-parse', '--show-toplevel'], process.env, timeoutMs)
  return root || null
}

// Runs one git call for a snapshot: null on failure, or at timeoutMs with its whole tree ended.
function snapshotGit(root, args, env, timeoutMs) {
  return new Promise((resolve) => {
    // owner: snapshotGit awaits it; dies when git exits, the timer ends its group, or the script exits
    const child = spawn('git', args, { cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'] })
    const out = []
    let ended = false
    let exited = false
    let exitWait = null
    const finish = (value) => {
      clearTimeout(timer)
      clearTimeout(exitWait)
      resolve(value)
    }
    // waits up to KILL_EXIT_WAIT_MS for the killed git; past that a temp index it still holds can remain
    const endTree = () => {
      if (ended) return
      ended = true
      try {
        killTree(child)
      } catch (err) {
        process.stderr.write(`prepush-green: snapshot git could not be ended (${err.code ?? err.message}); its children may still run\n`)
      }
      if (exited) return finish(null)
      child.once('exit', () => finish(null))
      exitWait = setTimeout(() => finish(null), KILL_EXIT_WAIT_MS)
    }
    const timer = setTimeout(endTree, timeoutMs)
    live.add(child)
    child.once('exit', () => {
      exited = true
    })
    let bytes = 0
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes <= SNAPSHOT_MAX_BYTES) {
        out.push(chunk)
        return
      }
      endTree()
      child.stdout.destroy()
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => {
      live.delete(child)
      finish(code === 0 && !ended ? Buffer.concat(out).toString('utf8').trim() : null)
    })
  })
}

/** Tree id of the working tree; null on failure or timeout (never touches the real index). */
export async function treeId(root, timeoutMs = SNAPSHOT_TIMEOUT_MS) {
  if (!root) return null
  const run = (args, env) => snapshotGit(root, args, env, timeoutMs)
  const gitDir = await run(['rev-parse', '--path-format=absolute', '--git-dir'])
  if (!gitDir) return null
  // git add -A skips assume-unchanged and skip-worktree entries, so the :/ scan finds every flagged file
  const flagged = await run(['ls-files', '-v', '--', ':/'])
  if (flagged === null || /^(?:[a-z]|S) /m.test(flagged)) return null
  const tmp = path.join(gitDir, `token-goat-green-${process.pid}-${randomBytes(4).toString('hex')}.index`)
  try {
    const real = process.env.GIT_INDEX_FILE || (await run(['rev-parse', '--path-format=absolute', '--git-path', 'index']))
    // a failed or empty lookup ends the id: a HEAD fallback drops the staged entries the real index holds
    if (!real) return null
    const env = { ...process.env, GIT_INDEX_FILE: tmp }
    if (existsSync(real)) {
      copyFileSync(real, tmp)
      // git trusts an entry's stat only while the index file is newer than the entry, so a copy keeping the real index's mtime lets a same-size rewrite with a restored mtime pass as unchanged; dating the copy 1 s after the epoch makes every entry racy (1 s, not 0, because git skips the racy check for a zero index timestamp)
      utimesSync(tmp, 1, 1)
    } else if ((await run(['read-tree', 'HEAD'], env)) === null) return null
    if ((await run(['add', '-A'], env)) === null) return null
    const id = await run(['write-tree'], env)
    return id && /^[0-9a-f]{40,64}$/.test(id) ? id : null
  } catch {
    return null
  } finally {
    // a killed git can hold the temp index or its lock; snapshotGit waits at most KILL_EXIT_WAIT_MS for it
    for (const file of [tmp, `${tmp}.lock`]) {
      try {
        rmSync(file, { force: true })
      } catch (err) {
        process.stderr.write(`prepush-green: could not remove temp index ${file}: ${err.message}\n`)
      }
    }
  }
}

/** @param {string} dir @param {string[]} out collects `relpath:sha` for every file under dir */
function hashTree(dir, base, out) {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) hashTree(full, base, out)
    else if (e.isFile()) out.push(`${path.relative(base, full)}:${sha256(readFileSync(full))}`)
  }
}

/** @param {string} root @returns {string} a hash of the built bundle under dist/ (dist/ is ignored, so the tree id does not see it), or 'none' when there is no dist/ */
function distHash(root) {
  try {
    const lines = []
    hashTree(path.join(root, 'dist'), root, lines)
    return sha256(lines.join('\n'))
  } catch {
    return 'none'
  }
}

/** @param {string} root @returns {string} the checkout's root as one spelling: absolute, forward slashes, a lowercase drive letter, so a record from one worktree is never read in another */
function normRoot(root) {
  return path.resolve(root).replace(/\\/g, '/').replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase())
}

/** @param {string} root @param {string} leg @param {Record<string, string | undefined>} env @returns {object} the key fields besides the tree id; a test leg also keys the built bundle (dist/ is ignored, so the tree id does not see it) */
export function keyParts(root, leg, env = process.env) {
  let deps = 'none'
  try {
    deps = sha256(readFileSync(path.join(root, 'node_modules', '.package-lock.json')))
  } catch {
    // no installed-dependency record: keyed as none, so it matches only another run without one
  }
  const dist = leg === STATIC_LEG ? 'n/a' : distHash(root)
  const envLines = Object.keys(env).filter((k) => ENV_KEYED.test(k) && !ENV_UNKEYED.test(k) && env[k] !== undefined).sort().map((k) => `${k}=${env[k]}`)
  return { leg, platform: process.platform, node: process.version, root: normRoot(root), deps, dist, env: sha256(envLines.join('\n')) }
}

/** @param {string | null} root @returns {Promise<string | null>} the record file; null when git is silent */
export async function storePath(root, env = process.env, timeoutMs = SNAPSHOT_TIMEOUT_MS) {
  if (env.PREPUSH_GREEN_STORE) return env.PREPUSH_GREEN_STORE
  if (!root) return null
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir']
  const common = await snapshotGit(root, args, process.env, timeoutMs)
  return common ? path.join(common, 'token-goat-prepush', 'green.json') : null
}

const isEntry = (e) =>
  e !== null && typeof e === 'object' && typeof e.tree === 'string' && typeof e.at === 'number' && Array.isArray(e.done) && e.done.every((d) => typeof d === 'string') &&
  ['leg', 'platform', 'node', 'deps', 'dist', 'env'].every((k) => typeof e[k] === 'string')

/** @param {string} store @returns {object[]} the sound entries; a missing, unreadable or malformed file is empty, which only ever costs a re-run */
export function readEntries(store) {
  try {
    const data = JSON.parse(readFileSync(store, 'utf8'))
    return Array.isArray(data?.entries) ? data.entries.filter(isEntry) : []
  } catch {
    return []
  }
}

const sameKey = (e, tree, parts) => e.tree === tree && Object.keys(parts).every((k) => e[k] === parts[k])

/** @param {string} store @param {string} tree @param {object} parts @param {string} name @returns {boolean} true when this exact name is recorded green on this exact key */
export function isGreen(store, tree, parts, name) {
  return readEntries(store).some((e) => sameKey(e, tree, parts) && e.done.includes(name))
}

const STALE_TMP_MS = 10 * 60 * 1000

/** @param {string} store @param {number} now removes this record's own temp files (named by recordGreen) older than STALE_TMP_MS, left by a write that crashed; a younger one may be a live writer's, so it stays. Never throws: a failed sweep leaves the files for the next write */
function sweepStaleTmp(store, now) {
  try {
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const own = new RegExp(`^${escapeRe(path.basename(store))}\\.\\d+\\.[0-9a-f]{8}\\.tmp$`)
    const dir = path.dirname(store)
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name)
      if (own.test(name) && now - statSync(file).mtimeMs > STALE_TMP_MS) rmSync(file, { force: true })
    }
  } catch {
    // no sweep this time: the stale files wait for the next record
  }
}

/** @param {string} store @param {string} tree @param {object} parts @param {string[]} names @param {number} [now] adds the names to the entry of this key, newest entries last, at most MAX_ENTRIES kept; atomic by rename, so a concurrent writer can drop this update but never corrupt the file */
export function recordGreen(store, tree, parts, names, now = Date.now()) {
  const entries = readEntries(store)
  const hit = entries.find((e) => sameKey(e, tree, parts))
  const rest = entries.filter((e) => e !== hit)
  const done = [...new Set([...(hit?.done ?? []), ...names])]
  const next = [...rest, { tree, ...parts, done, at: now }].sort((a, b) => a.at - b.at).slice(-MAX_ENTRIES)
  mkdirSync(path.dirname(store), { recursive: true })
  sweepStaleTmp(store, now)
  const tmp = `${store}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify({ entries: next }, null, 1)}\n`)
    renameSync(tmp, store)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

const quoteWin = (a) => (/^[\w./:=@+-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)

// limit: checks past 650 s are killed (fast-guards: 82.51 s, 3405 tests); revisit-when: a check nears 650 s
const CHECK_DEADLINE_MS = 650_000
// Resolves to 0 when a green record covers the check unrun or the command passes, else its exit code.
export async function runChecked(root, name, leg, cmd, env = process.env, publish, deadlineMs = CHECK_DEADLINE_MS) {
  const store = await storePath(root, env)
  const before = store && !recordOff(env) ? await treeId(root) : null
  // The guard suite reads the built bundle, which the tree id does not see, so its record is keyed by the bundle hash the test legs use.
  const base = before ? keyParts(root, leg, env) : null
  const keyed = (keyBase) => (keyBase && name === GUARDS_CHECK ? { ...keyBase, dist: distHash(root) } : keyBase)
  const parts = keyed(base)
  if (before && parts && store && !reuseOff(env) && isGreen(store, before, parts, name) &&
    (await snapshotTree(root, publish, before)) === before) {
    process.stdout.write(`pre-push: reused green ${name} (same tree ${before.slice(0, 12)}, ${leg}, ${process.platform}, node ${process.version})\n`)
    return 0
  }
  const win = process.platform === 'win32'
  // async, not spawnSync: stopOnSignals ends only live children; detached lets killTree reach the group
  const status = await new Promise((resolve) => {
    // owner: runChecked awaits it; dies when it exits, its deadline ends its group, or a stop signal does
    const child = spawn(win ? cmd.map(quoteWin).join(' ') : cmd[0], win ? [] : cmd.slice(1), { cwd: root ?? process.cwd(), stdio: 'inherit', shell: win, env, detached: !win })
    live.add(child)
    // a check past its deadline is ended with its tree and fails, so a hung check cannot stall the gate
    let overdue = false
    let done = false
    let timer = null
    let reap = null
    const settle = (code, reaped = false) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(reap)
      if (!overdue) return resolve(code)
      if (reaped) {
        process.stderr.write(`prepush-green: ${name} exceeded its ${deadlineMs / 1000} s deadline and did not exit after the kill\n`)
        process.stderr.write(`prepush-green: pid ${child.pid} may survive; end it by hand\n`)
        return resolve(124)
      }
      process.stderr.write(`prepush-green: ${name} exceeded its ${deadlineMs / 1000} s deadline and was killed\n`)
      resolve(124)
    }
    timer = setTimeout(() => {
      overdue = true
      // a kill that yields no exit, or throws, still settles once KILL_EXIT_WAIT_MS passes
      reap = setTimeout(() => settle(124, true), KILL_EXIT_WAIT_MS)
      try {
        killTree(child)
      } catch (err) {
        process.stderr.write(`prepush-green: ${name} could not be ended (${err.code ?? err.message}); its children may still run\n`)
      }
    }, deadlineMs)
    child.once('error', () => settle(1))
    child.once('exit', (code) => {
      live.delete(child)
      settle(code ?? 1)
    })
    // a spawn 'error' emits 'close' but never 'exit', so 'close' also drops the child from live
    child.once('close', () => live.delete(child))
  })
  if (status !== 0) return status
  if (before && parts && store && (await treeId(root)) === before) {
    try {
      // globalSetup can rebuild a stale dist/ during the run, so the record names the bundle left after it
      recordGreen(store, before, keyed(base), [name])
    } catch {
      // a record that cannot be written only costs a re-run
    }
  }
  return 0
}

/** @param {string} pkgPath @returns {Set<string> | null} the files the test:guards:fast script of package.json leaves out of the commit-time guards run; null when the script cannot be read or has no --exclude, so the caller reuses no guard file */
export function fastGuardsLeftOut(pkgPath = PACKAGE_JSON) {
  try {
    const script = JSON.parse(readFileSync(pkgPath, 'utf8')).scripts['test:guards:fast']
    const left = [...script.matchAll(/--exclude\s+(\S+)/g)].map((m) => m[1].replaceAll('"', '').replaceAll("'", ''))
    return left.length > 0 ? new Set(left) : null
  } catch {
    return null
  }
}

/** @param {string[]} files test files in order @param {object[]} entries @param {string} tree @param {object} parts the leg's key parts @param {object} staticParts @param {string} [pkgPath] the package.json that names the guard files the commit-time run leaves out @returns {{keep: string[], reused: string[]}} the files not yet green; a file under tests/guards/ is green when the static guards check is recorded on this tree with this leg's bundle hash, unless test:guards:fast leaves that file out (or its list cannot be read) */
export function splitGreen(files, entries, tree, parts, staticParts, pkgPath = PACKAGE_JSON) {
  const own = new Set(entries.filter((e) => sameKey(e, tree, parts)).flatMap((e) => e.done))
  const guards = entries.some((e) => sameKey(e, tree, { ...staticParts, dist: parts.dist }) && e.done.includes(GUARDS_CHECK))
  const left = guards ? fastGuardsLeftOut(pkgPath) : null
  const keep = []
  const reused = []
  for (const f of files) (own.has(f) || (guards && left && f.startsWith(GUARDS_DIR) && !left.has(f)) ? reused : keep).push(f)
  return { keep, reused }
}

const readList = (file) => readFileSync(file, 'utf8').split('\n').filter((l) => l !== '')

// Tree a hook publishes: the staged index, a pushed commit's tree, or (no publish named) the tree itself.
export async function snapshotTree(root, publish, wt, timeoutMs = SNAPSHOT_TIMEOUT_MS) {
  if (publish === undefined) return wt
  const run = (args) => snapshotGit(root, args, process.env, timeoutMs)
  if (publish === 'index') return run(['write-tree'])
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(publish)) return null
  return run(['rev-parse', '--verify', '-q', `${publish}^{tree}`])
}

// The value after --publish; without it, the PREPUSH_PUBLISH that run-all-checks.sh exports.
function publishArg(args) {
  const at = args.indexOf('--publish')
  return at < 0 ? process.env.PREPUSH_PUBLISH : (args[at + 1] ?? '')
}

async function main(argv, root, env) {
  const [cmd, ...rest] = argv
  if (cmd === 'id') {
    const id = await treeId(root)
    if (!id) return 1
    process.stdout.write(`${id}\n`)
    return 0
  }
  if (cmd === 'run') {
    const sep = rest.indexOf('--')
    const name = rest[0]
    const legAt = rest.indexOf('--leg')
    const leg = legAt > -1 && legAt < sep ? rest[legAt + 1] : STATIC_LEG
    if (!name || sep < 1 || sep === rest.length - 1) {
      process.stderr.write('usage: node scripts/prepush-green.mjs run NAME [--leg LEG] [--publish index|COMMIT] -- CMD ARGS...\n')
      return 2
    }
    return runChecked(root, name, leg, rest.slice(sep + 1), env, publishArg(rest.slice(0, sep)))
  }
  if (cmd === 'filter' || cmd === 'record-files') {
    const [leg, focus, treeFile] = rest
    if (!leg || !focus || !treeFile) return 2
    const store = await storePath(root, env)
    if (cmd === 'filter') {
      writeFileSync(treeFile, '')
      const outAt = rest.indexOf('--reused-out')
      const reusedOut = outAt > -1 ? (rest[outAt + 1] ?? '') : ''
      if (reusedOut) writeFileSync(reusedOut, '')
      if (!store || recordOff(env)) return 0
      const tree = await treeId(root)
      if (!tree) return 0
      writeFileSync(treeFile, `${tree}\n`)
      if (reuseOff(env) || (await snapshotTree(root, publishArg(rest), tree)) !== tree) return 0
      const files = readList(focus)
      const { keep, reused } = splitGreen(files, readEntries(store), tree, keyParts(root, leg, env), keyParts(root, STATIC_LEG, env))
      if (reused.length > 0) {
        writeFileSync(focus, keep.map((f) => `${f}\n`).join(''))
        if (reusedOut) writeFileSync(reusedOut, reused.map((f) => `${f}\n`).join(''))
        process.stdout.write(`pre-push: reused ${reused.length} green test file(s) on the same tree ${tree.slice(0, 12)} (${leg}, ${process.platform}, node ${process.version}): ${reused.slice(0, 8).join(', ')}${reused.length > 8 ? ', ...' : ''}; ${keep.length} left to run\n`)
      }
      return 0
    }
    const start = existsSync(treeFile) ? readFileSync(treeFile, 'utf8').trim() : ''
    if (!start || !store || recordOff(env) || (await treeId(root)) !== start) return 0
    try {
      recordGreen(store, start, keyParts(root, leg, env), readList(focus))
    } catch {
      // a record that cannot be written only costs a re-run
    }
    return 0
  }
  process.stderr.write('usage: node scripts/prepush-green.mjs id | run NAME [--leg LEG] [--publish index|COMMIT] -- CMD... | filter LEG FOCUS TREE_FILE [--publish index|COMMIT] [--reused-out FILE] | record-files LEG FOCUS TREE_FILE\n')
  return 2
}

if (isMainModule(import.meta.url)) {
  stopOnSignals()
  process.exitCode = await main(process.argv.slice(2), await repoRoot(process.cwd()), process.env)
}
