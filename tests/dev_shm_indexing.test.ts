import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdIndex } from '../src/cli.js'
import { devShmEphemeralDir, globalDbPath } from '../src/constants.js'
import { closeDb, getDb } from '../src/db.js'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { appendDirtyPath, dirtyQueuePath, enqueueDirtyPathsSafe } from '../src/hooks_index.js'
import { indexFileSync } from '../src/parser.js'
import { requeueStaleEmbeddings, staleShmPathsToRemove } from '../src/worker.js'

let testRoot: string | undefined
let testDbPath: string | undefined

function createPersistentTestDbPath(): string {
  testRoot = path.join(os.homedir(), '.cache', `token-goat-dev-shm-${process.pid}-${Date.now()}`)
  fs.mkdirSync(testRoot, { recursive: true })
  testDbPath = path.join(testRoot, 'global.db')
  return testDbPath
}

afterEach(() => {
  if (testDbPath !== undefined) closeDb(testDbPath)
  if (testRoot !== undefined) fs.rmSync(testRoot, { recursive: true, force: true })
  testRoot = undefined
  testDbPath = undefined
})

describe('persistent indexing of /dev/shm paths', () => {
  it.skipIf(process.platform !== 'linux')('does not write file, symbol, or chunk rows for /dev/shm files', () => {
    const dbPath = createPersistentTestDbPath()
    const db = getDb(dbPath)

    indexFileSync(
      '/dev/shm/token-goat-ephemeral.ts',
      dbPath,
      { bytes: Buffer.from('export const ephemeral = 1') } as Parameters<typeof indexFileSync>[2],
    )

    expect(db.prepare('SELECT COUNT(*) AS count FROM files WHERE path LIKE ?').get('/dev/shm/%')).toMatchObject({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM symbols WHERE file_path LIKE ?').get('/dev/shm/%')).toMatchObject({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM chunks WHERE file_path LIKE ?').get('/dev/shm/%')).toMatchObject({ count: 0 })
  })

  it.skipIf(process.platform !== 'linux')('does not queue /dev/shm paths for persistent storage', () => {
    const dbPath = createPersistentTestDbPath()
    const queueDir = path.dirname(dbPath)

    expect(enqueueDirtyPathsSafe(['/dev/shm/token-goat-ephemeral.ts'], { alreadyResolved: true, dir: queueDir })).toBe(0)
    expect(fs.existsSync(path.join(queueDir, 'queue', 'dirty.txt'))).toBe(false)
    expect(fs.existsSync(dbPath)).toBe(false)
  })

  it.skipIf(process.platform !== 'linux')('the edit hook append leaves a /dev/shm path out of a persistent queue', () => {
    // HAND-DERIVED: the queue line an edit to a /dev/shm file would leave, read back from the queue file itself.
    expect(appendDirtyPath('/dev/shm/token-goat-ephemeral.ts')).toBe(false)
    const queue = fs.existsSync(dirtyQueuePath()) ? fs.readFileSync(dirtyQueuePath(), 'utf8') : ''
    expect(queue).not.toContain('/dev/shm/token-goat-ephemeral.ts')
  })

  it.skipIf(process.platform !== 'linux')('refuses a /dev/shm index root before opening persistent storage', async () => {
    const dbPath = createPersistentTestDbPath()

    await expect(cmdIndex('/dev/shm', { dbPath })).rejects.toThrow('/dev/shm root')
    expect(fs.existsSync(dbPath)).toBe(false)
  })

  it.skipIf(process.platform === 'linux')('rejects --ephemeral outside Linux with a clear error', async () => {
    await expect(cmdIndex(process.cwd(), { ephemeral: true })).rejects.toThrow('--ephemeral requires /dev/shm on Linux')
  })

  it.skipIf(process.platform !== 'linux')('suggests --ephemeral when refusing a /dev/shm subdirectory into persistent storage', async () => {
    const dbPath = createPersistentTestDbPath()
    const sub = fs.mkdtempSync(path.join('/dev/shm', 'tg-eph-refuse-'))
    try {
      await expect(cmdIndex(sub, { dbPath })).rejects.toThrow('--ephemeral')
      expect(fs.existsSync(dbPath)).toBe(false)
    } finally {
      fs.rmSync(sub, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'linux')('indexes a /dev/shm subdirectory with --ephemeral without touching persistent storage', async () => {
    const sub = fs.mkdtempSync(path.join('/dev/shm', 'tg-eph-ok-'))
    const ephDir = path.join('/dev/shm', `tg-eph-dir-${process.pid}-${Date.now()}`)
    fs.writeFileSync(path.join(sub, 'sample.ts'), 'export function ephSample() { return 42 }\n')
    const persistentExisted = fs.existsSync(globalDbPath())
    const queueBefore = fs.existsSync(dirtyQueuePath()) ? fs.readFileSync(dirtyQueuePath(), 'utf8') : ''
    try {
      await cmdIndex(sub, { walk: true, ephemeral: true, ephemeralDir: ephDir })
      const ephDb = getDb(path.join(ephDir, 'global.db'))
      expect(ephDb.prepare('SELECT COUNT(*) AS count FROM symbols WHERE name = ?').get('ephSample')).toMatchObject({ count: 1 })
      expect(fs.existsSync(globalDbPath())).toBe(persistentExisted)
      expect(fs.existsSync(dirtyQueuePath()) ? fs.readFileSync(dirtyQueuePath(), 'utf8') : '').toBe(queueBefore)
    } finally {
      closeDb(path.join(ephDir, 'global.db'))
      fs.rmSync(ephDir, { recursive: true, force: true })
      fs.rmSync(sub, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform !== 'linux')('the ephemeral folder is private to its owner', () => {
  const made: string[] = []
  let savedUmask = 0
  beforeEach(() => {
    savedUmask = process.umask(0o022)
  })
  afterEach(() => {
    process.umask(savedUmask)
    for (const p of made.splice(0)) {
      closeDb(path.join(p, 'global.db'))
      fs.rmSync(p, { recursive: true, force: true })
    }
  })
  const fresh = (): string => {
    const p = path.join('/dev/shm', `tg-eph-priv-${process.pid}-${made.length}-${Date.now()}`)
    made.push(p)
    return p
  }
  const checkout = (): string => {
    const sub = fs.mkdtempSync(path.join('/dev/shm', 'tg-eph-src-'))
    made.push(sub)
    fs.writeFileSync(path.join(sub, 'sample.ts'), 'export function ephSample() { return 42 }\n')
    return sub
  }

  it('makes the folder with no group or other bits from outside /dev/shm, and leaves the parent mode alone', async () => {
    const dir = fresh()
    const parentBefore = fs.statSync('/dev/shm').mode
    await cmdIndex(checkout(), { walk: true, ephemeral: true, ephemeralDir: dir })
    expect(fs.statSync(dir).mode & 0o077).toBe(0)
    expect(fs.statSync('/dev/shm').mode).toBe(parentBefore)
  })

  it('takes the group and other bits off an own folder that exists with mode 755', async () => {
    const dir = fresh()
    fs.mkdirSync(dir, { mode: 0o755 })
    fs.chmodSync(dir, 0o755)
    await cmdIndex(checkout(), { walk: true, ephemeral: true, ephemeralDir: dir })
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.existsSync(path.join(dir, 'global.db'))).toBe(true)
  })

  it('refuses a link in the folder\'s place and leaves what it points at unchanged', async () => {
    const target = fs.mkdtempSync(path.join('/dev/shm', 'tg-eph-target-'))
    made.push(target)
    fs.chmodSync(target, 0o755)
    const dir = fresh()
    fs.symlinkSync(target, dir)
    await expect(cmdIndex(checkout(), { walk: true, ephemeral: true, ephemeralDir: dir })).rejects.toThrow('Refusing to use ephemeral storage')
    expect(fs.statSync(target).mode & 0o777).toBe(0o755)
    expect(fs.readdirSync(target)).toEqual([])
  })

  it('keeps using an own folder that is already private, the same one a run from inside /dev/shm uses', async () => {
    const dir = fresh()
    fs.mkdirSync(dir, { mode: 0o700 })
    const before = fs.statSync(dir).ino
    await cmdIndex(checkout(), { walk: true, ephemeral: true, ephemeralDir: dir })
    expect(fs.statSync(dir).ino).toBe(before)
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  })
})

describe.skipIf(process.platform !== 'linux')('the built bundle indexes ephemerally and reads it back from the checkout', () => {
  const realDir = devShmEphemeralDir()
  // The real folder may belong to a live session, so the row runs only when it is absent and removes it afterwards.
  it.skipIf(process.platform !== 'linux' || fs.existsSync(realDir))('index --ephemeral from outside makes the real folder private, and symbol finds the symbol from the checkout', () => {
    const sub = fs.mkdtempSync(path.join('/dev/shm', 'tg-eph-bundle-'))
    const bundle = path.join(process.cwd(), 'dist', 'token-goat.mjs')
    const saved = process.umask(0o022)
    try {
      fs.writeFileSync(path.join(sub, 'sample.ts'), 'export function ephBundleSample() { return 42 }\n')
      const indexed = spawnSync(process.execPath, [bundle, 'index', '--ephemeral', '--walk', sub], { cwd: process.cwd(), encoding: 'utf8', env: process.env })
      expect(indexed.status, indexed.stderr).toBe(0)
      expect(fs.statSync(realDir).mode & 0o077).toBe(0)
      const found = spawnSync(process.execPath, [bundle, 'symbol', 'ephBundleSample'], { cwd: sub, encoding: 'utf8', env: process.env })
      expect(found.stdout).toContain('ephBundleSample')
    } finally {
      process.umask(saved)
      fs.rmSync(realDir, { recursive: true, force: true })
      fs.rmSync(sub, { recursive: true, force: true })
    }
  })
})

describe('the stale-embed walk drops indexed /dev/shm rows the queue can never index', () => {
  it('selects exactly the paths the queue filter drops, on every platform', () => {
    // HAND-DERIVED: stub filter; the real one is isDroppedFromQueue, exercised by the Linux test below.
    const dropped = (filePath: string): boolean => filePath.startsWith('/dev/shm/')
    expect(staleShmPathsToRemove(['/dev/shm/a.ts', '/home/u/project/b.ts'], '/home/u/.token-goat', dropped)).toEqual(['/dev/shm/a.ts'])
  })

  it.skipIf(process.platform !== 'linux')('removes an indexed /dev/shm row with its symbols and queues nothing for it', () => {
    // A data directory under the temp dir is persistent, so the /dev/shm path is one no queue drain can index.
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shm-walk-'))
    testDbPath = path.join(testRoot, 'global.db')
    const db = getDb(testDbPath)
    const shmPath = `/dev/shm/tg-walk-${process.pid}.ts`
    db.prepare('INSERT INTO files (path, sha, indexed_at) VALUES (?, ?, ?)').run(shmPath, 'stale-sha', 1)
    db.prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end) VALUES (?, ?, ?, ?, ?)').run(shmPath, 'ephemeral', 'function', 1, 1)

    requeueStaleEmbeddings(testRoot, '')

    expect(db.prepare('SELECT COUNT(*) AS count FROM files WHERE path = ?').get(shmPath)).toMatchObject({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM symbols WHERE file_path = ?').get(shmPath)).toMatchObject({ count: 0 })
    const queued = fs.existsSync(dirtyQueuePathFor(testRoot)) ? fs.readFileSync(dirtyQueuePathFor(testRoot), 'utf8') : ''
    expect(queued).not.toContain(shmPath)
  })
})
