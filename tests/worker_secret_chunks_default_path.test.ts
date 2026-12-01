// Provenance: HAND-DERIVED: a synthetic secret-named file and a stale chunk row; the expected result is the drop the default worker drain applies.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-secret-data-'))
const PROJECT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-secret-proj-'))
const SECRET_MARKER = 'FX8_SYNTHETIC_SECRET_MARKER'

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  return { ...actual, dataDir: () => DATA_DIR }
})

const { drainOnce } = await import('../src/worker.js')
const { appendDirtyPath } = await import('../src/hooks_index.js')
const { canonicalizeIndexPath } = await import('../src/parser.js')
const { closeAllDbs, getDb } = await import('../src/db.js')

// The same database the default drain writes: drainOnce(dir) opens path.join(dir, 'global.db').
const DB_PATH = path.join(DATA_DIR, 'global.db')

/** Count chunk rows whose text carries the synthetic secret marker. */
function secretChunkRows(): number {
  const db = getDb(DB_PATH, { create: true })
  return (db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE instr(text, ?) > 0').get(SECRET_MARKER) as { n: number }).n
}

afterAll(() => {
  closeAllDbs()
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true })
})

describe('the default worker drain over a secret file', () => {
  it('drops the stale secret chunk through the real default indexer, not an injected callback', () => {
    // id_rsa is secret-named and not a dotenv file, so it is an embed-excluded secret.
    const raw = path.join(PROJECT_DIR, 'id_rsa')
    fs.writeFileSync(raw, `${SECRET_MARKER}\n`)
    const secret = canonicalizeIndexPath(raw)
    getDb(DB_PATH, { create: true })
      .prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
      .run(secret, 1, 1, SECRET_MARKER, 'code')
    expect(secretChunkRows(), 'the stale chunk an earlier index left is in place before the drain').toBe(1)

    appendDirtyPath(secret)
    drainOnce(DATA_DIR)

    expect(secretChunkRows(), 'the default drain drops the secret file chunk').toBe(0)
  })
})
