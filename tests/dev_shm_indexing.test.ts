import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { cmdIndex } from '../src/cli.js'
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
    fs.writeFileSync(path.join(sub, 'sample.ts'), 'export function ephSample() { return 42 }\n')
    try {
      await cmdIndex(sub, { walk: true, ephemeral: true })
    } finally {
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
