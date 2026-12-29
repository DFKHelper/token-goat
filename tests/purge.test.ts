/** `uninstall --purge`. Uninstall deliberately leaves the data directories alone, which is right for a reinstall and wrong for offboarding a machine: "remove it by hand" is not something an organisation can put in a runbook when there are two roots and they differ per platform. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { sealDirectory, unsealDirectory } from './helpers/seal-directory.js'
import { dataDirForHome } from '../src/constants.js'
import { isKnownDataName, KNOWN_DATA_NAMES } from '../src/paths.js'
import { INSTALL_ID_FILE } from '../src/resident_process.js'
import { directorySize, formatBytes, purgeDataDirectories, purgeRoots } from '../src/purge.js'

const ENV_KEYS = ['TOKEN_GOAT_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA'] as const

let root: string
let saved: Record<string, string | undefined>

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-purge-'))
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env['TOKEN_GOAT_HOME'] = path.join(root, 'home')
  process.env['XDG_DATA_HOME'] = path.join(root, 'share')
  process.env['LOCALAPPDATA'] = path.join(root, 'share')
  const constants = await import('../src/constants.js')
  constants._resetDataDirCacheForTesting()
})

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  const constants = await import('../src/constants.js')
  constants._resetDataDirCacheForTesting()
  fs.rmSync(root, { recursive: true, force: true })
})

function seed(dir: string, name: string, bytes: number): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), 'x'.repeat(bytes))
}

describe('directorySize', () => {
  it('counts nested files, not just the top level', () => {
    seed(path.join(root, 'a'), 'one.txt', 100)
    seed(path.join(root, 'a', 'b', 'c'), 'two.txt', 50)

    expect(directorySize(path.join(root, 'a'))).toBe(150)
  })

  it('returns zero for a directory that does not exist rather than throwing', () => {
    expect(directorySize(path.join(root, 'missing'))).toBe(0)
  })
})

describe('purgeRoots', () => {
  it('names both roots, because the index and the session state live in different places', () => {
    const roots = purgeRoots()

    expect(roots.length).toBe(2)
    expect(roots.some((r) => r.includes('home'))).toBe(true)
  })

  it('does not list the same root twice when the two resolve to one directory', () => {
    // The collision is built by pointing the home at whatever the data directory resolved to on this platform. Asserting set size equals array length would pass without ever colliding.
    process.env['TOKEN_GOAT_HOME'] = purgeRoots()[0] as string

    expect(purgeRoots().length).toBe(1)
  })

  // HAND-DERIVED: a TOKEN_GOAT_HOME set from Git Bash carries forward slashes and maybe a trailing one, while the data directory is built with path.join; both roots must come back in the platform's own spelling so the purge report prints one kind of separator.
  it('returns each root resolved, so a forward-slash TOKEN_GOAT_HOME prints like the data directory', () => {
    process.env['TOKEN_GOAT_HOME'] = path.join(root, 'home').split(path.sep).join('/') + '/'

    const roots = purgeRoots()

    expect(roots).toContain(path.join(root, 'home'))
    for (const r of roots) expect(r).toBe(path.resolve(r))
  })

  // HAND-DERIVED: the data directory under a second spelling (forward slashes, a trailing slash, upper case where the filesystem folds case) is still one directory, which must be purged once rather than purged and then reported as already gone.
  it('does not list the data directory twice when TOKEN_GOAT_HOME spells it differently', () => {
    const data = purgeRoots().find((r) => r !== path.join(root, 'home')) as string
    const respelled = data.split(path.sep).join('/') + '/'
    process.env['TOKEN_GOAT_HOME'] = process.platform === 'win32' ? respelled.toUpperCase() : respelled

    expect(purgeRoots()).toEqual([data])
  })
})

describe('purgeDataDirectories', () => {
  it('deletes both roots and reports the bytes each held', () => {
    const home = path.join(root, 'home')
    seed(path.join(home, 'sessions'), 'session.json', 40)
    seed(home, INSTALL_ID_FILE, 0)
    const data = purgeRoots().find((r) => r !== home)
    expect(data).toBeDefined()
    seed(data as string, 'global.db', 60)

    const result = purgeDataDirectories()

    expect(result.failed).toEqual([])
    expect(result.removed.map((r) => r.bytes).sort((a, b) => a - b)).toEqual([40, 60])
    expect(fs.existsSync(home)).toBe(false)
    expect(fs.existsSync(data as string)).toBe(false)
  })

  it('reports a root that was never there as absent rather than as removed', () => {
    const result = purgeDataDirectories()

    expect(result.removed).toEqual([])
    expect(result.absent.length).toBe(2)
  })

  it('reports a root it cannot reach as failed, not as absent', async (ctx) => {
    // A root behind a permission wall looks exactly like a missing one to fs.existsSync, and "already gone" is the one answer this command must never give about data that is still there. The wall goes on the parent, because what a sealed directory hides is its contents, not its own entry.
    const walled = path.join(root, 'walled')
    const home = path.join(walled, 'home')
    seed(home, 'session.json', 40)
    process.env['TOKEN_GOAT_HOME'] = home
    const constants = await import('../src/constants.js')
    constants._resetDataDirCacheForTesting()
    // ctx.skip rather than a bare return, so a runner that ignores the permission change (root, or an elevated shell) reports a skipped test instead of a passing one.
    if (!sealDirectory(walled)) ctx.skip()
    try {
      if (fs.existsSync(home)) ctx.skip()

      const result = purgeDataDirectories()

      expect(result.absent, 'a root that is still on disk was reported as already gone').not.toContain(
        home,
      )
      expect(result.failed.map((f) => f.path)).toContain(home)
    } finally {
      unsealDirectory(walled)
    }
  })

  it('does not touch anything outside the two roots', () => {
    const bystander = path.join(root, 'someone-elses-data')
    seed(bystander, 'keep.txt', 10)
    seed(path.join(root, 'home'), 'session.json', 10)

    purgeDataDirectories()

    expect(fs.existsSync(path.join(bystander, 'keep.txt'))).toBe(true)
  })
})

// Ruling 395-V: a root named by a variable is the user's folder too, so only token-goat's own top-level names in it go.
describe('purgeDataDirectories with a root from a variable', () => {
  // purgeRoots() is [data directory, home directory]; the variables in beforeEach point both under `root`.
  function variableRoots(): { data: string; home: string } {
    const [data, home] = purgeRoots() as [string, string]
    return { data, home }
  }

  it('deletes only token-goat names and keeps a file the user put beside them', () => {
    const { data } = variableRoots()
    seed(data, 'global.db', 30)
    seed(data, 'notes.txt', 10)

    const result = purgeDataDirectories()

    expect(fs.existsSync(path.join(data, 'global.db'))).toBe(false)
    expect(fs.existsSync(path.join(data, 'notes.txt'))).toBe(true)
    expect(result.kept?.some((k) => k.path === data && k.reason.includes('notes.txt'))).toBe(true)
  })

  it('removes every top-level name token-goat writes and keeps only the user file beside them', () => {
    const { data } = variableRoots()
    const dirs = new Set(['projects', 'nb_strip', 'models', 'cache', 'recovery_pairs', 'web_cache', 'vscode-dedupe', 'queue', 'probe', 'sessions', 'session_snapshots', 'ocr-cache', 'image_shrink_cache', 'bash_repair', 'native', 'bash_outputs', 'web_outputs', 'content', 'doc_compacts'])
    for (const name of KNOWN_DATA_NAMES) {
      if (dirs.has(name)) seed(path.join(data, name), 'x.txt', 1)
      else seed(data, name, 1)
    }
    seed(data, 'notes.txt', 10)

    // An empty scan: the host configs of this machine are not read, so the hook targets under native/ are not kept by a config.
    purgeDataDirectories({ configs: [], ambiguous: [] })

    expect(fs.readdirSync(data)).toEqual(['notes.txt'])
  })

  it('removes a database sidecar and a prefixed marker, and keeps a user file that only resembles one', () => {
    const { data } = variableRoots()
    seed(data, 'global.db', 30)
    seed(data, 'global.db-wal', 5)
    seed(data, 'hook-server.key', 5)
    seed(data, 'worker-notes.txt', 10)

    purgeDataDirectories({ configs: [], ambiguous: [] })

    expect(fs.readdirSync(data)).toEqual(['worker-notes.txt'])
  })

  // HAND-DERIVED: the name endpointFor writes under the data directory in src/hook_ipc.ts, `hooks-<16 hex>-<slot>.sock`.
  it('removes the hook server socket from the data directory and keeps a user file named hooks-', () => {
    const { data } = variableRoots()
    seed(data, 'global.db', 30)
    seed(data, 'hooks-0123456789abcdef-0.sock', 1)
    seed(data, 'hooks-notes.txt', 10)

    purgeDataDirectories({ configs: [], ambiguous: [] })

    expect(fs.readdirSync(data)).toEqual(['hooks-notes.txt'])
  })

  it('names at most five kept entries, then a count of the rest', () => {
    const { data } = variableRoots()
    seed(data, 'global.db', 30)
    for (let i = 0; i < 7; i++) seed(data, `user-${i}.txt`, 1)

    const result = purgeDataDirectories()
    const reason = result.kept?.find((k) => k.path === data)?.reason ?? ''

    expect(reason).toContain('and 2 more')
    expect(reason.match(/user-\d\.txt/g)?.length).toBe(5)
  })

  it('deletes nothing from a root with no token-goat proof file', () => {
    const { data, home } = variableRoots()
    seed(data, 'notes.txt', 10)
    seed(home, 'notes.txt', 10)

    const result = purgeDataDirectories()

    expect(fs.existsSync(path.join(data, 'notes.txt'))).toBe(true)
    expect(fs.existsSync(path.join(home, 'notes.txt'))).toBe(true)
    expect(result.kept?.filter((k) => k.reason.includes('proof')).map((k) => k.path)).toEqual(
      expect.arrayContaining([data, home]),
    )
  })

  it('removes the folder itself once only token-goat names were in it', () => {
    const { data } = variableRoots()
    seed(data, 'global.db', 30)
    seed(data, INSTALL_ID_FILE, 5)

    const result = purgeDataDirectories()

    expect(fs.existsSync(data)).toBe(false)
    expect(result.removed.find((r) => r.path === data)?.bytes).toBe(35)
  })

  it('still removes a default root whole, with the files in it', async () => {
    const home = path.join(root, 'userhome')
    const before = Object.fromEntries([...ENV_KEYS, 'HOME', 'USERPROFILE', 'VITEST_ALLOW_REAL_DATA_DIR'].map((k) => [k, process.env[k]]))
    const restore = (): void => {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
    for (const k of ENV_KEYS) delete process.env[k]
    process.env['HOME'] = home
    process.env['USERPROFILE'] = home
    process.env['VITEST_ALLOW_REAL_DATA_DIR'] = '1'
    const constants = await import('../src/constants.js')
    try {
      constants._resetDataDirCacheForTesting()
      const data = dataDirForHome(home)
      seed(data, 'notes.txt', 10)
      seed(path.join(home, '.token-goat'), 'notes.txt', 10)

      purgeDataDirectories()

      expect(fs.existsSync(data)).toBe(false)
      expect(fs.existsSync(path.join(home, '.token-goat'))).toBe(false)
    } finally {
      restore()
      constants._resetDataDirCacheForTesting()
    }
  })

  it('removes only the link when a default root is a link, keeps what it points at and says so', async () => {
    const home = path.join(root, 'userhome')
    const before = Object.fromEntries([...ENV_KEYS, 'HOME', 'USERPROFILE', 'VITEST_ALLOW_REAL_DATA_DIR'].map((k) => [k, process.env[k]]))
    for (const k of ENV_KEYS) delete process.env[k]
    process.env['HOME'] = home
    process.env['USERPROFILE'] = home
    process.env['VITEST_ALLOW_REAL_DATA_DIR'] = '1'
    const constants = await import('../src/constants.js')
    try {
      constants._resetDataDirCacheForTesting()
      const data = dataDirForHome(home)
      const target = path.join(root, 'elsewhere')
      seed(target, 'global.db', 40)
      fs.mkdirSync(path.dirname(data), { recursive: true })
      fs.symlinkSync(target, data, 'junction')

      const result = purgeDataDirectories()

      expect(fs.existsSync(path.join(target, 'global.db'))).toBe(true)
      expect(fs.existsSync(data)).toBe(false)
      expect(result.removed.find((r) => r.path === data)?.bytes ?? 0).toBe(0)
      const note = result.kept?.find((k) => k.path === fs.realpathSync.native(target))
      expect(note?.reason).toContain('link')
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      constants._resetDataDirCacheForTesting()
    }
  })

  it('names only entries that a path helper in src writes under a data root, all on the known list', () => {
    const written = new Set<string>()
    const pattern = /\b(?:dataDir(?:\(\))?|tokenGoatHome\(\)|DATA_DIR)\s*,\s*'([^']+)'/g
    const visit = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) visit(full)
        else if (entry.name.endsWith('.ts')) for (const m of fs.readFileSync(full, 'utf8').matchAll(pattern)) written.add(m[1] as string)
      }
    }
    visit(path.resolve(process.cwd(), 'src'))

    expect(written.size).toBeGreaterThan(10)
    expect([...written].filter((name) => !KNOWN_DATA_NAMES.has(name))).toEqual([])
    expect(KNOWN_DATA_NAMES.has(INSTALL_ID_FILE)).toBe(true)
  })

  // PROVENANCE: HAND-DERIVED. The names come from the constants src declares and joins to a data root by identifier, e.g. `path.join(dataDir(), CACHE_FILE)`; the scan above sees only a quoted second argument.
  it('lists every name a constant joined to a data root writes, and fails on one it cannot resolve', () => {
    const sources = new Map<string, string>()
    const visit = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) visit(full)
        else if (entry.name.endsWith('.ts')) sources.set(path.relative(process.cwd(), full).replaceAll('\\', '/'), fs.readFileSync(full, 'utf8'))
      }
    }
    visit(path.resolve(process.cwd(), 'src'))
    const constants = new Map<string, Set<string>>()
    for (const text of sources.values()) {
      for (const m of text.matchAll(/\bconst\s+([A-Za-z_]\w*)(?:\s*:\s*[^=\n]+)?\s*=\s*'([^'/\\]+)'/g)) {
        const set = constants.get(m[1] as string) ?? new Set<string>()
        set.add(m[2] as string)
        constants.set(m[1] as string, set)
      }
    }
    const joined = /\b(?:join|resolve)\(\s*(?:dataDir(?:\(\))?|tokenGoatHome\(\)|DATA_DIR)\s*,\s*([A-Z][A-Z0-9_]*)\s*[,)]/g
    const problems: string[] = []
    for (const [file, text] of sources) {
      for (const m of text.matchAll(joined)) {
        const names = constants.get(m[1] as string)
        if (names === undefined) problems.push(`${file}: ${m[1]} is joined to a data root but no string constant of that name was found`)
        else for (const name of names) if (!KNOWN_DATA_NAMES.has(name)) problems.push(`${file}: '${name}' (${m[1]}) is not on KNOWN_DATA_NAMES`)
      }
    }
    expect(problems).toEqual([])
    // A file of the user's that only resembles a listed name is not ours.
    for (const foreign of ['skills.md', 'write-marks-old', 'hook-entry.json.bak', 'workspace-evidence.txt']) expect(isKnownDataName(foreign)).toBe(false)
  })

  // The scan above reads only literal arguments, so a name joined to a data root through a variable (`join(dir, 'worker.pid')`) is missed. These producers are listed by hand: each file must still write its literal, and each name must be on the list.
  it('lists every name a variable-joined producer writes under a data root', () => {
    const producers: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['src/worker_lifecycle.ts', ['worker.pid', 'worker.stamp', 'worker-cooldown.json', 'worker-errors.log', 'worker-healthcheck.marker']],
      ['src/worker.ts', ['worker-rss-handoff.json']],
      ['src/hook_ipc.ts', ['hook-server.key']],
      ['src/stats.ts', ['stats-write-failed.marker', 'stats-write-failed.log']],
      ['src/db_write_marks.ts', ['lock-holders.log', 'write-marks']],
      ['src/hook_pointer.ts', ['hook-entry.json', 'hook-broken.json']],
      ['src/evidence_cache.ts', ['workspace-evidence.json']],
      ['src/skill_cache.ts', ['skills']],
      ['src/doc_compact.ts', ['doc_compacts']],
      ['src/bash_output_cache.ts', ['bash_outputs']],
      ['src/disk_cache.ts', ['web_outputs']],
      ['src/content_store.ts', ['content']],
    ]
    const missing: string[] = []
    for (const [file, names] of producers) {
      const text = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8')
      for (const name of names) {
        if (!text.includes(`'${name}'`)) missing.push(`${file} no longer writes '${name}'`)
        if (!KNOWN_DATA_NAMES.has(name)) missing.push(`'${name}' (${file}) is not on KNOWN_DATA_NAMES`)
      }
    }
    expect(missing).toEqual([])
  })
})

describe('formatBytes', () => {
  it('uses the unit the size calls for', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe('3.00 GB')
  })

  // HAND-DERIVED: the neighboring byte counts straddle the one-decimal carry.
  it('carries rounded sizes without changing the remaining formats', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1024)).toBe('1.0 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(1048524)).toBe('1023.9 KB')
    expect(formatBytes(1048525)).toBe('1.0 MB')
    expect(formatBytes(1048570)).toBe('1.0 MB')
    expect(formatBytes(1048575)).toBe('1.0 MB')
    expect(formatBytes(1048576)).toBe('1.0 MB')
    expect(formatBytes(1073689395)).toBe('1023.9 MB')
    expect(formatBytes(1073689396)).toBe('1.00 GB')
    expect(formatBytes(1073741000)).toBe('1.00 GB')
    expect(formatBytes(1073741823)).toBe('1.00 GB')
    expect(formatBytes(1099511627776)).toBe('1024.00 GB')
    expect(formatBytes(-1048575)).toBe('-1048575 B')
  })
})

// The CLI half. The delete logic above is unit-tested; what a runbook actually depends on is that `uninstall --purge` reaches it, and that it refuses while the worker is alive rather than deleting files the worker is about to rewrite. The roots come from purgeRoots() rather than a hardcoded layout, because the data directory sits somewhere different on every platform.
describe('uninstall --purge through the built bundle', () => {
  const bundle = path.resolve(process.cwd(), 'dist', 'token-goat.mjs')

  function run(): { status: number | null; output: string } {
    const result = spawnSync(process.execPath, [bundle, 'uninstall', '--purge'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: root, USERPROFILE: root },
    })
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  }

  it('deletes the data it finds and says how much it reclaimed', () => {
    const roots = purgeRoots()
    for (const dir of roots) seed(dir, 'global.db', 4096)

    const { status, output } = run()

    expect(status).toBe(0)
    expect(output).toContain('reclaimed')
    for (const dir of roots) expect(fs.existsSync(path.join(dir, 'global.db'))).toBe(false)
  })

  it('reports a real directory size rounded across the MB boundary', () => {
    const dataRoot = purgeRoots()[0] as string
    seed(dataRoot, 'global.db', 1048575)

    const { status, output } = run()

    expect(status).toBe(0)
    expect(output).toContain('1.0 MB reclaimed')
  })

  it('does not take a live pid that is not a worker for a running worker, and purges', () => {
    const dataRoot = purgeRoots()[0] as string
    seed(dataRoot, 'global.db', 4096)
    fs.writeFileSync(path.join(dataRoot, 'worker.pid'), String(process.pid))
    fs.mkdirSync(path.join(dataRoot, 'queue'), { recursive: true })
    fs.writeFileSync(path.join(dataRoot, 'queue', 'drain-heartbeat'), String(process.pid))

    const { output } = run()

    expect(output).not.toContain('token-goat worker stop')
    expect(fs.existsSync(path.join(dataRoot, 'global.db'))).toBe(false)
  })
})
