import type * as FsModule from 'node:fs'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempDir } from './helpers/temp-config.js'

// HAND-DERIVED: EBUSY is the errno an antivirus or sync client's hold on a just-written file raises on Windows; the failure is scripted on the ledger file only, no real lock is taken.
const script = vi.hoisted(() => ({ failures: 0, dataDir: '' }))

vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof FsModule>()
  const readFileSync = ((p: unknown, ...rest: unknown[]) => {
    if (script.failures !== 0 && String(p).endsWith('created-configs.json')) {
      if (script.failures > 0) script.failures -= 1
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    return (original.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof original.readFileSync
  return { ...original, default: { ...original, readFileSync }, readFileSync }
})

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, dataDir: () => script.dataDir }
})

const { recordCreatedConfig, hasCreatedConfig } = await import('../src/bridges/created_configs.js')

let ledger: string
let stderr: string[]

beforeEach(() => {
  script.failures = 0
  script.dataDir = tempDir()
  ledger = path.join(script.dataDir, 'created-configs.json')
  stderr = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})

afterEach(() => {
  script.failures = 0
  vi.restoreAllMocks()
})

describe('recordCreatedConfig after a failed read of the ledger', () => {
  it('a lock that clears is waited out and the earlier entries survive', () => {
    const earlier = path.join(script.dataDir, 'earlier.json')
    recordCreatedConfig(earlier)
    script.failures = 1
    recordCreatedConfig(path.join(script.dataDir, 'later.json'))
    script.failures = 0
    expect(hasCreatedConfig(earlier)).toBe(true)
    expect(hasCreatedConfig(path.join(script.dataDir, 'later.json'))).toBe(true)
  })

  it('a read that keeps failing writes nothing and says so', () => {
    const earlier = path.join(script.dataDir, 'earlier.json')
    recordCreatedConfig(earlier)
    const before = fs.readFileSync(ledger, 'utf8')
    script.failures = -1
    recordCreatedConfig(path.join(script.dataDir, 'later.json'))
    script.failures = 0
    expect(fs.readFileSync(ledger, 'utf8')).toBe(before)
    expect(stderr.join('')).toContain('could not read')
    expect(hasCreatedConfig(earlier)).toBe(true)
  })
})
