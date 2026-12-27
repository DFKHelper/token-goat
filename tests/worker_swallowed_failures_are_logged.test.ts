// A failed saved-project-map build and an embed failure that escapes indexFileEmbeddings reach worker-errors.log, one bounded line each. Before the fix both ended in an empty catch, so a daemon that never built a map, or never stamped an embed, left no trace. Provenance: HAND-DERIVED. The map failure is the saved-map builder throwing, injected through a module mock of project_map_refresh; the embed failure is a SQLite trigger that refuses the embed_sha stamp, the lasting write failure a locked or full database gives.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mapBuild = vi.hoisted(() => ({ fail: true, calls: 0 }))

vi.mock('../src/project_map_refresh.js', () => ({
  servePendingProjectMapRequests: vi.fn(() => {
    mapBuild.calls += 1
    if (mapBuild.fail) throw new Error(`map build refused ${'x'.repeat(5000)}`)
    return true
  }),
}))

const { closeDb, getDb } = await import('../src/db.js')
const { fingerprintFile } = await import('../src/fingerprint.js')
const { makeIndexer, serveProjectMapRequestsLogged } = await import('../src/worker.js')

let dir = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-swallowed-'))
  mapBuild.fail = true
  mapBuild.calls = 0
})

afterEach(() => {
  closeDb(path.join(dir, 'global.db'))
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function errorLog(): string {
  const file = path.join(dir, 'worker-errors.log')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}

describe('a failed saved project map build', () => {
  it('writes one bounded line to the worker error log, once until a build succeeds', () => {
    expect(serveProjectMapRequestsLogged(dir)).toBe(false)
    expect(serveProjectMapRequestsLogged(dir)).toBe(false)

    const lines = errorLog().split('\n').filter((l) => l.includes('project map'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('map build refused')
    expect(lines[0]!.length).toBeLessThan(600)

    mapBuild.fail = false
    expect(serveProjectMapRequestsLogged(dir)).toBe(true)
    mapBuild.fail = true
    serveProjectMapRequestsLogged(dir)
    // The error log folds an identical repeat into the line above it, so a second write shows as a count.
    const after = errorLog().split('\n').filter((l) => l.includes('project map'))
    expect(after, 'a new failure after a success is written again, folded into the first line').toHaveLength(1)
    expect(after[0]).toContain('repeated 2 times')
  })
})

describe('an embed failure that escapes indexFileEmbeddings', () => {
  it('is written to the worker error log', async () => {
    const f = path.join(dir, 'embed-stamp.ts')
    fs.writeFileSync(f, 'export function x(): number {\n  return 1\n}\n')
    const sha = fingerprintFile(f)
    const dbPath = path.join(dir, 'global.db')
    getDb(dbPath).exec(`CREATE TRIGGER refuse_embed_stamp BEFORE UPDATE OF embed_sha ON files BEGIN SELECT RAISE(ABORT, 'embed stamp refused (injected)'); END`)

    await makeIndexer(dbPath)(f, sha as string)

    expect(errorLog()).toContain('embed stamp refused (injected)')
  })
})
