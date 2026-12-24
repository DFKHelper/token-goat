import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { cmdIndex } from '../src/cli.js'
import { closeDb, getDb } from '../src/db.js'
import { appendDirtyPath, dirtyQueuePath, enqueueDirtyPathsSafe } from '../src/hooks_index.js'
import { indexFileSync } from '../src/parser.js'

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
})
