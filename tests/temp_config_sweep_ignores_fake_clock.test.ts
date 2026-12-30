// Fixture provenance: HAND-DERIVED. The folders are made here on the real disk; their ages are set with utimesSync and never come from the code under test.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DAY_MS = 24 * 60 * 60 * 1000

describe('tests/helpers/temp-config sweep of old roots', () => {
  let base = ''
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env['TG_TEST_INDEXABLE_ROOT']
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sweep-base-'))
    process.env['TG_TEST_INDEXABLE_ROOT'] = base
    vi.resetModules()
  })

  afterEach(() => {
    vi.useRealTimers()
    if (saved === undefined) delete process.env['TG_TEST_INDEXABLE_ROOT']
    else process.env['TG_TEST_INDEXABLE_ROOT'] = saved
    fs.rmSync(base, { recursive: true, force: true })
  })

  function makeRoot(name: string, ageMs: number, owner?: number): string {
    const dir = path.join(base, name)
    fs.mkdirSync(path.join(dir, '0'), { recursive: true })
    fs.writeFileSync(path.join(dir, '0', 'live.txt'), 'x')
    if (owner !== undefined) fs.writeFileSync(path.join(dir, '.owner'), String(owner))
    const when = new Date(Date.now() - ageMs)
    fs.utimesSync(dir, when, when)
    return dir
  }

  it('keeps a live neighbour folder when a fake clock is three days ahead', async () => {
    const neighbour = makeRoot('tg-test-cfg-neighbour', 0)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 3 * DAY_MS)
    const { indexableDir } = await import('./helpers/temp-config.js')
    indexableDir()
    expect(fs.existsSync(path.join(neighbour, '0', 'live.txt'))).toBe(true)
  })

  it('keeps a folder that is old on disk while its owner process is alive', async () => {
    const owned = makeRoot('tg-test-cfg-owned', 3 * DAY_MS, process.pid)
    const { indexableDir } = await import('./helpers/temp-config.js')
    indexableDir()
    expect(fs.existsSync(path.join(owned, '0', 'live.txt'))).toBe(true)
  })

  it('still removes a folder that is old on disk and has no live owner', async () => {
    const abandoned = makeRoot('tg-test-cfg-abandoned', 3 * DAY_MS)
    const { indexableDir } = await import('./helpers/temp-config.js')
    indexableDir()
    expect(fs.existsSync(abandoned)).toBe(false)
  })
})
