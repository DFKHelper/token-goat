import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { keyParts, MAX_ENTRIES, readEntries, recordGreen, runChecked, SNAPSHOT_TIMEOUT_MS, splitGreen, STATIC_LEG, treeId } from '../scripts/prepush-green.mjs'
import { killProcessTree } from '../src/process_tree.js'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'
import { waitGone } from './helpers/process_alive.js'
import { spawnAsync } from './helpers/spawn_async.js'

const REPO = process.cwd()
const TOOL = path.join(REPO, 'scripts', 'prepush-green.mjs')
const GIT_VARS = ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE']
const saved: Record<string, string | undefined> = {}
let root = ''
let store = ''

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: root, encoding: 'utf8' }).trim()
}

function write(rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  writeFileSync(path.join(root, rel), text)
}

// One fixed past mtime for every file a row rewrites, so a change is seen through its content and never through a clock tick
const PINNED = new Date('2001-09-09T00:00:00Z')
function pin(rel: string): void {
  utimesSync(path.join(root, rel), PINNED, PINNED)
}

// The hook knobs stay out of the checked environment, so only what a test sets reaches the tool
function envWith(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:TG_)?PREPUSH_|^TG_PREPUSH_NO_REUSE$/.test(k) && !GIT_VARS.includes(k)))
  return { ...base, PREPUSH_GREEN_STORE: store, ...extra }
}

// A command that appends one line to a counter file each time it really runs
function counterCmd(extra = ''): string[] {
  write('count.mjs', `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(path.join(root, 'ran.txt').replace(/\\/g, '/'))}, 'x\\n')\n${extra}`)
  return ['node', path.join(root, 'count.mjs').replace(/\\/g, '/')]
}

const runs = (): number => (existsSync(path.join(root, 'ran.txt')) ? readFileSync(path.join(root, 'ran.txt'), 'utf8').split('\n').filter(Boolean).length : 0)

// The seeded repository is built once, by the four git starts it takes, and every row starts from a copy of its files: a git start costs a fifth of a second on a slow host and the rows each used to pay four of them before their first assertion.
let seed = ''

beforeAll(() => {
  for (const k of GIT_VARS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  seed = mkdtempSync(path.join(tmpdir(), 'tg-green-seed-'))
  root = seed
  git('init', '-q')
  write('.gitignore', 'ran.txt\nignored.txt\n.green-store/\n')
  write('src/a.ts', 'export const a = 1\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'seed')
  root = ''
  for (const k of GIT_VARS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

afterAll(() => {
  rmSync(seed, { recursive: true, force: true })
})

beforeEach(() => {
  for (const k of GIT_VARS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  root = mkdtempSync(path.join(tmpdir(), 'tg-green-'))
  store = path.join(root, '.green-store', 'green.json')
  cpSync(seed, root, { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(`${root}-lists`, { recursive: true, force: true })
  for (const k of GIT_VARS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('treeId', () => {
  // The rewrite keeps the size and the indexed mtime, so the stat matches the staged entry and only a content comparison can see it
  it('sees a same-size rewrite that keeps the indexed mtime', async () => {
    write('src/a.ts', 'export const a = 1\n')
    pin('src/a.ts')
    git('add', 'src/a.ts')
    const staged = await treeId(root)
    write('src/a.ts', 'export const a = 2\n')
    pin('src/a.ts')
    expect(await treeId(root)).not.toBe(staged)
  })

  it('is stable for an unchanged tree and leaves the real index alone', async () => {
    const before = readFileSync(path.join(root, '.git', 'index'))
    const a = await treeId(root)
    expect(a).toMatch(/^[0-9a-f]{40,64}$/)
    expect(await treeId(root)).toBe(a)
    expect(readFileSync(path.join(root, '.git', 'index')).equals(before)).toBe(true)
    expect(git('status', '--porcelain')).toBe('')
    expect(readdirSync(path.join(root, '.git')).filter((n) => n.endsWith('.index'))).toEqual([])
  })

  it('changes when an unstaged tracked file is edited', async () => {
    const before = await treeId(root)
    write('src/a.ts', 'export const a = 2\n')
    expect(git('diff', '--name-only')).toBe('src/a.ts')
    expect(await treeId(root)).not.toBe(before)
  })

  it('changes when an untracked file appears, and not for an ignored one', async () => {
    const before = await treeId(root)
    write('ignored.txt', 'noise\n')
    expect(await treeId(root)).toBe(before)
    write('src/new.ts', 'export const n = 1\n')
    expect(await treeId(root)).not.toBe(before)
  })

  it('is null outside a repository', async () => {
    const plain = mkdtempSync(path.join(tmpdir(), 'tg-green-plain-'))
    try {
      expect(await treeId(plain)).toBeNull()
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })

  // src/types.ts owns the value and the script cannot import it, so a test pins the copy
  it('bounds a snapshot git call at the GIT_DEFAULT_TIMEOUT_MS that src/types.ts declares', () => {
    const src = readFileSync(path.join(REPO, 'src', 'types.ts'), 'utf8')
    const declared = Number(/export const GIT_DEFAULT_TIMEOUT_MS = ([\d_]+)/.exec(src)?.[1].replace(/_/g, ''))
    expect(SNAPSHOT_TIMEOUT_MS).toBe(declared)
  })

  // A clean filter that never returns stands in for a stalled one: the snapshot ends its tree and answers null
  it('answers null and ends the filter when a clean filter never returns', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tg-green-stall-'))
    const repo = path.join(dir, 'repo')
    const started = path.join(dir, 'started')
    const latch = path.join(dir, 'latch')
    let pending: Promise<string | null> | undefined
    try {
      mkdirSync(repo)
      const gitIn = (args: string[]): void => {
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo })
      }
      gitIn(['init', '-q'])
      gitIn(['config', 'filter.blk.clean', "sh -c 'touch ../started; cat >/dev/null; while [ ! -e ../latch ]; do sleep 0.1; done'"])
      writeFileSync(path.join(repo, '.gitattributes'), '*.blk filter=blk\n')
      gitIn(['add', '.gitattributes'])
      writeFileSync(path.join(repo, 'x.blk'), 'x\n')
      // backstop: answers only if no bound ends the call, so a removed bound fails the assertion
      let backstop: ReturnType<typeof setTimeout> | undefined
      const stuck = new Promise<string>((resolve) => {
        backstop = setTimeout(() => resolve('never returned'), 10000)
      })
      pending = treeId(repo, 3000)
      const id = await Promise.race([pending, stuck]).finally(() => clearTimeout(backstop))
      expect(existsSync(started)).toBe(true)
      expect(id).toBeNull()
    } finally {
      writeFileSync(latch, '')
      // wait for git to exit before removing its directory; an unbounded call returns only after the latch
      await pending
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})

describe('snapshotTree', () => {
  it('answers null and reaps git when a promisor fetch never returns', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'prepush-snap-'))
    const fwd = (p: string): string => p.replace(/\\/g, '/')
    const shPath = (p: string): string => `'${fwd(p).replace(/^([A-Za-z]):/, (_, d: string) => `/${d}`)}'`
    const gitAt = (cwd: string, ...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8' }).trim()
    const remote = path.join(dir, 'remote')
    const local = path.join(dir, 'local')
    const stall = path.join(dir, 'stall.mjs')
    const driver = path.join(dir, 'driver.mjs')
    const pidFile = path.join(dir, 'stall.pid')
    let proc: ReturnType<typeof spawn> | undefined
    try {
      mkdirSync(remote)
      mkdirSync(local)
      gitAt(remote, 'init', '-q')
      gitAt(remote, 'commit', '-q', '--allow-empty', '-m', 'one')
      gitAt(remote, 'commit', '-q', '--allow-empty', '-m', 'two')
      const promised = gitAt(remote, 'rev-parse', 'HEAD')
      // A promisor remote whose upload-pack never answers, so git blocks in the fetch the way a hung network does
      gitAt(local, 'init', '-q')
      gitAt(local, 'remote', 'add', 'origin', fwd(remote))
      gitAt(local, 'config', 'core.repositoryformatversion', '1')
      gitAt(local, 'config', 'extensions.partialClone', 'origin')
      gitAt(local, 'config', 'remote.origin.promisor', 'true')
      gitAt(local, 'config', 'remote.origin.partialclonefilter', 'blob:none')
      gitAt(local, 'config', 'remote.origin.uploadpack', `${shPath(process.execPath)} ${shPath(stall)} ${shPath(pidFile)}`)
      writeFileSync(stall, "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.argv[2], String(process.pid))\nsetInterval(() => {}, 1 << 30)\n")
      writeFileSync(driver, "const [moduleUrl, root, publish, bound] = process.argv.slice(2)\nconst { snapshotTree } = await import(moduleUrl)\nprocess.stdout.write(JSON.stringify(await snapshotTree(root, publish, 'working-tree', Number(bound))))\n")
      const child = spawn(process.execPath, [driver, pathToFileURL(TOOL).href, fwd(local), promised, '5000'], { stdio: ['ignore', 'pipe', 'pipe'] })
      proc = child
      const stdout: string[] = []
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk.toString()))
      let failsafe: ReturnType<typeof setTimeout> | undefined
      const stuck = new Promise<null>((resolve) => {
        failsafe = setTimeout(() => { killProcessTree(child.pid); resolve(null) }, 15_000)
      })
      const closed = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on('close', (status, signal) => resolve({ status, signal }))
      })
      const run = await Promise.race([closed, stuck]).finally(() => clearTimeout(failsafe))
      expect(run?.status).toBe(0)
      expect(run?.signal).toBeNull()
      expect(JSON.parse(stdout.join(''))).toBeNull()
      expect(existsSync(pidFile)).toBe(true)
      expect(await waitGone(Number(readFileSync(pidFile, 'utf8')))).toBe(true)
    } finally {
      if (proc?.pid !== undefined && proc.exitCode === null && proc.signalCode === null) killIfCommandLine(proc.pid, (line) => line.includes(path.basename(dir)), { tree: true })
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0
      if (Number.isInteger(pid) && pid > 1) killIfCommandLine(pid, (line) => line.includes(path.basename(dir)))
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 45_000)
})

describe('runChecked', () => {
  it('runs once, then reuses the green result and says so', async () => {
    const cmd = counterCmd()
    expect(await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())).toBe(0)
    expect(runs()).toBe(1)
    expect(await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())).toBe(0)
    expect(runs()).toBe(1)
  })

  it('runs again when an unstaged edit or an untracked file moves the tree', async () => {
    const cmd = counterCmd()
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    write('src/a.ts', 'export const a = 3\n')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(2)
    write('src/untracked.ts', 'export const u = 1\n')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(3)
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(3)
  })

  // git add -A skips assume-unchanged and skip-worktree entries: an edit to one must still re-run
  it('runs again when an assume-unchanged tracked file is edited', async () => {
    const cmd = counterCmd()
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(1)
    git('update-index', '--assume-unchanged', 'src/a.ts')
    write('src/a.ts', 'export const a = 2\n')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(2)
  })

  it('runs again when a skip-worktree tracked file is edited', async () => {
    const cmd = counterCmd()
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(1)
    git('update-index', '--skip-worktree', 'src/a.ts')
    write('src/a.ts', 'export const a = 2\n')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(2)
  })

  it('reuses only the exact check name and the exact leg', async () => {
    const cmd = counterCmd()
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    await runChecked(root, 'typecheck', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(2)
    await runChecked(root, 'lint', 'win', cmd, envWith())
    expect(runs()).toBe(3)
  })

  it('records nothing for a failed command', async () => {
    write('fail.mjs', 'process.exit(3)\n')
    const cmd = ['node', path.join(root, 'fail.mjs').replace(/\\/g, '/')]
    expect(await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())).toBe(3)
    expect(readEntries(store)).toEqual([])
  })

  it('records nothing when the tree moved during the run', async () => {
    const touch = `import * as fs from 'node:fs'\nfs.appendFileSync(${JSON.stringify(path.join(root, 'src/a.ts').replace(/\\/g, '/'))}, '// moved\\n')\n`
    const cmd = counterCmd(touch)
    expect(await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())).toBe(0)
    expect(readEntries(store)).toEqual([])
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(2)
  })

  it('PREPUSH_FULL=1 ignores the record and TG_PREPUSH_NO_REUSE=1 neither reads nor writes one', async () => {
    const cmd = counterCmd()
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith({ PREPUSH_FULL: '1' }))
    expect(runs()).toBe(2)
    rmSync(path.dirname(store), { recursive: true, force: true })
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith({ TG_PREPUSH_NO_REUSE: '1' }))
    expect(existsSync(store)).toBe(false)
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith({ TG_PREPUSH_NO_REUSE: '1' }))
    expect(runs()).toBe(5)
  })

  // HAND-DERIVED: four unusable store contents, each a distinct way the file can be wrong: truncated JSON, a JSON null, an entry of the wrong shape, an empty file.
  it.each(['{"entries": [', 'null', '{"entries": [{"tree": 1}]}', ''])('treats the corrupt record file %j as empty and replaces it with a sound one', async (bad) => {
    mkdirSync(path.dirname(store), { recursive: true })
    writeFileSync(store, bad)
    const cmd = counterCmd()
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(1)
    expect(readEntries(store)).toHaveLength(1)
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith())
    expect(runs()).toBe(1)
  })

  it('a changed env knob, node version or dependency record changes the key', () => {
    const base = keyParts(root, STATIC_LEG, {})
    expect(keyParts(root, STATIC_LEG, { TG_SOMETHING: '1' }).env).not.toBe(base.env)
    expect(keyParts(root, STATIC_LEG, { PREPUSH_FULL: '1', TG_PREPUSH_WSL: '1' })).toEqual(base)
    write('node_modules/.package-lock.json', '{"a":1}')
    const withDeps = keyParts(root, STATIC_LEG, {})
    expect(withDeps.deps).not.toBe(base.deps)
    write('node_modules/.package-lock.json', '{"a":2}')
    expect(keyParts(root, STATIC_LEG, {}).deps).not.toBe(withDeps.deps)
    expect(base.node).toBe(process.version)
    expect(base.platform).toBe(process.platform)
  })

  it('keys the built bundle for a test leg only', () => {
    write('dist/x.mjs', 'one')
    const a = keyParts(root, 'win', {})
    write('dist/x.mjs', 'two')
    expect(keyParts(root, 'win', {}).dist).not.toBe(a.dist)
    expect(keyParts(root, STATIC_LEG, {}).dist).toBe('n/a')
  })
})

describe('the snapshot a hook publishes', () => {
  beforeEach(() => {
    counterCmd()
    git('add', 'count.mjs')
    git('commit', '-q', '-m', 'counter')
  })

  it('reuses the record when the staged tree is the working tree', async () => {
    write('src/a.ts', 'export const a = 2\n')
    git('add', 'src/a.ts')
    const cmd = counterCmd()
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), 'index')
    expect(runs()).toBe(1)
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), 'index')
    expect(runs()).toBe(1)
  })

  it('runs again when an unstaged edit moves the tree off the staged snapshot', async () => {
    const cmd = counterCmd()
    write('src/a.ts', 'export const a = 2\n')
    git('add', 'src/a.ts')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), 'index')
    expect(runs()).toBe(1)
    write('src/a.ts', 'export const a = 3\n')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), 'index')
    expect(runs()).toBe(2)
  })

  it('does not reuse a record for a staged tree the checks never ran on', async () => {
    const cmd = counterCmd()
    write('src/a.ts', 'export const a = 1\n')
    git('add', 'src/a.ts')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), 'index')
    expect(runs()).toBe(1)
    write('src/a.ts', 'export const a = 2\n')
    git('add', 'src/a.ts')
    write('src/a.ts', 'export const a = 1\n')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), 'index')
    expect(runs()).toBe(2)
  })

  it('does not reuse the record for HEAD when the outgoing commit has another tree', async () => {
    const cmd = counterCmd()
    const head = git('rev-parse', 'HEAD')
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), head)
    expect(runs()).toBe(1)
    write('src/b.ts', 'export const b = 1\n')
    git('add', 'src/b.ts')
    const outgoing = git('commit-tree', git('write-tree'), '-p', head, '-m', 'outgoing')
    git('reset', '-q')
    rmSync(path.join(root, 'src', 'b.ts'))
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), outgoing)
    expect(runs()).toBe(2)
    await runChecked(root, 'lint', STATIC_LEG, cmd, envWith(), head)
    expect(runs()).toBe(2)
  })
})

describe('the hook call sites', () => {
  beforeEach(() => {
    counterCmd()
    git('add', 'count.mjs')
    git('commit', '-q', '-m', 'counter')
  })

  // A text pin: the pre-commit lines do not run here, so this checks only their flags.
  it('names the staged index on every pre-commit check', () => {
    const lefthook = readFileSync(path.join(REPO, 'lefthook.yml'), 'utf8')
    for (const leg of ['lint', 'typecheck', 'typecheck:tests']) expect(lefthook).toContain(`prepush-green.mjs run ${leg} --publish index -- npm run ${leg}`)
    expect(readFileSync(path.join(REPO, '.lefthook-scripts', 'run-guards.sh'), 'utf8')).toContain('prepush-green.mjs run guards --publish index --')
  })

  it('reuses a commit-time record only when the staged index holds the tree that ran', () => {
    const cmd = counterCmd()
    write('src/a.ts', 'export const a = 1\n')
    pin('src/a.ts')
    git('add', 'src/a.ts')
    write('src/a.ts', 'export const a = 2\n')
    pin('src/a.ts')
    const commit = () => execFileSync(process.execPath, [TOOL, 'run', 'lint', '--publish', 'index', '--', ...cmd], { cwd: root, env: envWith(), encoding: 'utf8' })
    commit()
    expect(runs()).toBe(1)
    commit()
    expect(runs()).toBe(2)
    // Unpinned on purpose: git add trusts a stat that still matches the entry, so this rewrite must move the mtime to be staged
    write('src/a.ts', 'export const a = 2\n')
    git('add', 'src/a.ts')
    commit()
    expect(runs()).toBe(2)
  })

  it('reuses a push-time record only when the outgoing commit holds the tree that ran', () => {
    const cmd = counterCmd()
    const head = git('rev-parse', 'HEAD')
    write('src/a.ts', 'export const a = 2\n')
    pin('src/a.ts')
    const push = (sha: string) => execFileSync(process.execPath, [TOOL, 'run', 'lint', '--', ...cmd], { cwd: root, env: envWith({ PREPUSH_PUBLISH: sha }), encoding: 'utf8' })
    push(head)
    expect(runs()).toBe(1)
    push(head)
    expect(runs()).toBe(2)
    git('commit', '-q', '-am', 'pushed')
    push(git('rev-parse', 'HEAD'))
    expect(runs()).toBe(2)
  })
})

describe('the record file', () => {
  it('keeps at most the cap, newest entries', () => {
    const parts = keyParts(root, STATIC_LEG, {})
    for (let i = 0; i < MAX_ENTRIES + 5; i++) recordGreen(store, `tree${i}`.padEnd(40, '0'), parts, ['lint'], 1000 + i)
    const entries = readEntries(store)
    expect(entries).toHaveLength(MAX_ENTRIES)
    expect(entries[0]?.tree.startsWith('tree5')).toBe(true)
    expect(readFileSync(store).length).toBeLessThan(32 * 1024)
  })

  it('sweeps only its own temp files left stale by a crashed write', () => {
    const parts = keyParts(root, STATIC_LEG, {})
    mkdirSync(path.dirname(store), { recursive: true })
    const stale = `${store}.4242.0a1b2c3d.tmp`
    const fresh = `${store}.4243.0a1b2c3e.tmp`
    const foreign = path.join(path.dirname(store), 'other.json.4242.0a1b2c3d.tmp')
    for (const f of [stale, fresh, foreign]) writeFileSync(f, 'partial')
    const old = new Date(Date.now() - 20 * 60 * 1000)
    utimesSync(stale, old, old)
    utimesSync(foreign, old, old)
    recordGreen(store, 'a'.repeat(40), parts, ['lint'])
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(foreign)).toBe(true)
    expect(readEntries(store)).toHaveLength(1)
  })

  it('stays parseable while several writers race', async () => {
    const parts = keyParts(root, STATIC_LEG, {})
    write('racer.mjs', `import { recordGreen } from ${JSON.stringify(`file:///${TOOL.replace(/\\/g, '/')}`)}\nrecordGreen(process.argv[2], process.argv[3], JSON.parse(process.argv[4]), ['lint'])\n`)
    const racers = Array.from({ length: 6 }, (_, i) => new Promise<void>((resolve) => {
      const child = spawn('node', [path.join(root, 'racer.mjs'), store, `t${i}`.padEnd(40, '0'), JSON.stringify(parts)], { stdio: 'ignore' })
      child.on('close', () => resolve())
      child.on('error', () => resolve())
    }))
    await Promise.all(racers)
    const text = readFileSync(store, 'utf8')
    expect(() => JSON.parse(text)).not.toThrow()
    expect(readEntries(store).length).toBeGreaterThan(0)
    expect(readdirSync(path.dirname(store)).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })
})

describe('test file reuse', () => {
  const parts = (leg: string) => keyParts(root, leg, {})

  it('drops the files already green on the key and the guard files when guards were green', () => {
    const tree = 'a'.repeat(40)
    recordGreen(store, tree, parts('win'), ['tests/a.test.ts'])
    recordGreen(store, tree, { ...parts(STATIC_LEG), dist: parts('win').dist }, ['guards'])
    const files = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/guards/g.test.ts']
    expect(splitGreen(files, readEntries(store), tree, parts('win'), parts(STATIC_LEG))).toEqual({ keep: ['tests/b.test.ts'], reused: ['tests/a.test.ts', 'tests/guards/g.test.ts'] })
    expect(splitGreen(files, readEntries(store), 'b'.repeat(40), parts('win'), parts(STATIC_LEG)).reused).toEqual([])
    expect(splitGreen(files, readEntries(store), tree, parts('wsl'), parts(STATIC_LEG)).keep).toEqual(['tests/a.test.ts', 'tests/b.test.ts'])
  })

  it('never reuses the green guards record for a file test:guards:fast leaves out', () => {
    const tree = 'a'.repeat(40)
    recordGreen(store, tree, { ...parts(STATIC_LEG), dist: parts('win').dist }, ['guards'])
    // HAND-DERIVED: the three --exclude names in the test:guards:fast script of package.json.
    const left = ['installer_writes_are_contained', 'markup_attribute_scan_stays_linear', 'read_hook_commands_run_as_printed'].map((n) => `tests/guards/${n}.test.ts`)
    const files = [...left, 'tests/guards/g.test.ts']
    expect(splitGreen(files, readEntries(store), tree, parts('win'), parts(STATIC_LEG))).toEqual({ keep: left, reused: ['tests/guards/g.test.ts'] })
  })

  it('runs every guard file when package.json cannot be read for the excluded list', () => {
    const tree = 'a'.repeat(40)
    recordGreen(store, tree, { ...parts(STATIC_LEG), dist: parts('win').dist }, ['guards'])
    const files = ['tests/guards/g.test.ts']
    expect(splitGreen(files, readEntries(store), tree, parts('win'), parts(STATIC_LEG), path.join(root, 'no-such-package.json')).keep).toEqual(files)
  })

  it('reuses a guard file only while the bundle the guards read is unchanged', async () => {
    write('.gitignore', 'ran.txt\nignored.txt\n.green-store/\ndist/\n')
    write('dist/x.mjs', 'one')
    git('add', '-A')
    git('commit', '-q', '-m', 'bundle')
    const cmd = counterCmd()
    const tree = await treeId(root) ?? ''
    expect(tree).toMatch(/^[0-9a-f]{40,64}$/)
    expect(await runChecked(root, 'guards', STATIC_LEG, cmd, envWith())).toBe(0)
    expect(runs()).toBe(1)
    const guardFile = ['tests/guards/g.test.ts']
    // The run's env is keyed too, so the split is judged under the same env the record was written with.
    const keys = (leg: string) => keyParts(root, leg, envWith())
    expect(splitGreen(guardFile, readEntries(store), tree, keys('win'), keys(STATIC_LEG)).reused).toEqual(guardFile)
    write('dist/x.mjs', 'two')
    expect(await treeId(root)).toBe(tree)
    expect(splitGreen(guardFile, readEntries(store), tree, keys('win'), keys(STATIC_LEG)).keep).toEqual(guardFile)
  })

  it('records a guard run under the bundle the run left on disk, not the stale one hashed before it', async () => {
    write('.gitignore', 'ran.txt\nignored.txt\n.green-store/\ndist/\n')
    write('dist/x.mjs', 'old')
    git('add', '-A')
    git('commit', '-q', '-m', 'bundle')
    const bundle = path.join(root, 'dist', 'x.mjs').replace(/\\/g, '/')
    // Stands in for the globalSetup rebuild, which replaces a stale bundle while the guard run is in progress
    const cmd = counterCmd(`;(await import('node:fs')).writeFileSync(${JSON.stringify(bundle)}, 'new')\n`)
    const tree = await treeId(root) ?? ''
    const guardFile = ['tests/guards/g.test.ts']
    const keys = (leg: string) => keyParts(root, leg, envWith())
    expect(await runChecked(root, 'guards', STATIC_LEG, cmd, envWith())).toBe(0)
    expect(runs()).toBe(1)
    write('dist/x.mjs', 'new')
    expect(splitGreen(guardFile, readEntries(store), tree, keys('win'), keys(STATIC_LEG)).reused).toEqual(guardFile)
    write('dist/x.mjs', 'old')
    expect(splitGreen(guardFile, readEntries(store), tree, keys('win'), keys(STATIC_LEG)).reused).toEqual([])
  })

  it('keys a record by the checkout root, so another worktree never honours it', () => {
    const tree = 'a'.repeat(40)
    recordGreen(store, tree, parts('win'), ['tests/a.test.ts'])
    expect(parts('win').root).toMatch(/^(?:[a-z]:)?\//)
    expect(parts('win').root).not.toContain('\\')
    expect(splitGreen(['tests/a.test.ts'], readEntries(store), tree, { ...parts('win'), root: 'd:/elsewhere' }, parts(STATIC_LEG)).reused).toEqual([])
    expect(splitGreen(['tests/a.test.ts'], readEntries(store), tree, parts('win'), parts(STATIC_LEG)).reused).toEqual(['tests/a.test.ts'])
  })

  it('the filter and record-files commands round-trip through the real tool', () => {
    // outside the repository, as the hook's log dir is, so these files do not move the tree
    mkdirSync(`${root}-lists`, { recursive: true })
    const list = path.join(`${root}-lists`, 'focus.txt')
    const treeFile = path.join(`${root}-lists`, 'tree.txt')
    const run = (...a: string[]): string => execFileSync('node', [TOOL, ...a], { cwd: root, encoding: 'utf8', env: envWith() })
    writeFileSync(list, 'tests/a.test.ts\ntests/b.test.ts\n')
    expect(run('filter', 'win', list, treeFile)).toBe('')
    expect(readFileSync(list, 'utf8')).toBe('tests/a.test.ts\ntests/b.test.ts\n')
    run('record-files', 'win', list, treeFile)
    writeFileSync(list, 'tests/a.test.ts\ntests/b.test.ts\ntests/c.test.ts\n')
    const out = run('filter', 'win', list, treeFile)
    expect(out).toContain('reused 2 green test file(s)')
    expect(readFileSync(list, 'utf8')).toBe('tests/c.test.ts\n')
    writeFileSync(list, 'tests/a.test.ts\n')
    run('filter', 'win', list, treeFile)
    expect(readFileSync(list, 'utf8')).toBe('')
    write('src/a.ts', 'export const a = 9\n')
    writeFileSync(list, 'tests/a.test.ts\n')
    run('filter', 'win', list, treeFile)
    expect(readFileSync(list, 'utf8')).toBe('tests/a.test.ts\n')
  })

  it('filter --reused-out lists the files it dropped, and an empty file when it dropped none or reuse is off', () => {
    mkdirSync(`${root}-lists`, { recursive: true })
    const list = path.join(`${root}-lists`, 'focus-out.txt')
    const treeFile = path.join(`${root}-lists`, 'tree-out.txt')
    const reusedFile = path.join(`${root}-lists`, 'reused-out.txt')
    const run = (env: NodeJS.ProcessEnv): string => execFileSync('node', [TOOL, 'filter', 'win', list, treeFile, '--reused-out', reusedFile], { cwd: root, encoding: 'utf8', env })
    writeFileSync(list, 'tests/a.test.ts\ntests/b.test.ts\n')
    run(envWith())
    execFileSync('node', [TOOL, 'record-files', 'win', list, treeFile], { cwd: root, encoding: 'utf8', env: envWith() })
    writeFileSync(list, 'tests/a.test.ts\ntests/c.test.ts\n')
    writeFileSync(reusedFile, 'stale\n')
    run(envWith())
    expect(readFileSync(list, 'utf8')).toBe('tests/c.test.ts\n')
    expect(readFileSync(reusedFile, 'utf8')).toBe('tests/a.test.ts\n')
    writeFileSync(list, 'tests/z.test.ts\n')
    run(envWith())
    expect(readFileSync(reusedFile, 'utf8')).toBe('')
    writeFileSync(list, 'tests/a.test.ts\n')
    writeFileSync(reusedFile, 'stale\n')
    run(envWith({ TG_PREPUSH_NO_REUSE: '1' }))
    expect(readFileSync(list, 'utf8')).toBe('tests/a.test.ts\n')
    expect(readFileSync(reusedFile, 'utf8')).toBe('')
  })

  it('record-files writes nothing when the tree moved since the filter', () => {
    mkdirSync(`${root}-lists`, { recursive: true })
    const list = path.join(`${root}-lists`, 'focus.txt')
    const treeFile = path.join(`${root}-lists`, 'tree.txt')
    const run = (...a: string[]): string => execFileSync('node', [TOOL, ...a], { cwd: root, encoding: 'utf8', env: envWith() })
    writeFileSync(list, 'tests/a.test.ts\n')
    run('filter', 'win', list, treeFile)
    write('src/a.ts', 'export const a = 5\n')
    run('record-files', 'win', list, treeFile)
    expect(readEntries(store)).toEqual([])
  })
})

/** A git stand-in: a copy of node preloaded to record its pid and block forever on a git-style invocation. */
function neverGit(dir: string): { bin: string; pidFile: string; env: NodeJS.ProcessEnv } {
  const bin = path.join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  cpSync(process.execPath, path.join(bin, process.platform === 'win32' ? 'git.exe' : 'git'))
  const preload = path.join(dir, 'never-git.cjs')
  writeFileSync(preload, [
    "if (!String(process.argv[1]).endsWith('.mjs')) {",
    "  require('node:fs').writeFileSync(process.env.STAND_PID_FILE, String(process.pid))",
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)',
    '}',
  ].join('\n'))
  const pidFile = path.join(dir, 'stand-in.pid')
  const nodeOptions = `${process.env['NODE_OPTIONS'] ?? ''} --require ${preload.split(path.sep).join('/')}`
  return { bin, pidFile, env: { ...process.env, NODE_OPTIONS: nodeOptions, STAND_PID_FILE: pidFile } }
}

describe('storePath', () => {
  it('answers null when git never returns, so the checks run instead of reusing a record', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'prepush-store-'))
    const driver = path.join(dir, 'driver.mjs')
    const { bin, pidFile, env } = neverGit(dir)
    let standPid = 0
    try {
      writeFileSync(driver, [
        "import path from 'node:path'",
        'const [moduleUrl, root, binDir, bound] = process.argv.slice(2)',
        "process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`",
        'const { storePath } = await import(moduleUrl)',
        'process.stdout.write(JSON.stringify(await storePath(root, {}, Number(bound))))',
      ].join('\n'))
      const run = await spawnAsync(process.execPath, [driver, pathToFileURL(TOOL).href, REPO, bin, '300'], { env, timeoutMs: 20_000 })
      expect(existsSync(pidFile), 'the git stand-in was never reached').toBe(true)
      standPid = Number(readFileSync(pidFile, 'utf8'))
      expect(run.status, run.stderr).toBe(0)
      expect(JSON.parse(run.stdout)).toBeNull()
      expect(await waitGone(standPid)).toBe(true)
    } finally {
      if (standPid > 1) killIfCommandLine(standPid, (line) => line.includes(path.basename(dir)))
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 45_000)
})
