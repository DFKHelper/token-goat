/** Regression: dropping the rows of denied files rebuilt the whole rule check (config load, rule compile, cwd resolution) for every distinct file, so a name spread over thousands of files spent seconds there; one sweep now builds it once. Provenance: HAND-DERIVED, the paths and the counts are computed here, independent of the code. */

import { describe, expect, it, vi } from 'vitest'

import type * as ConfigModule from '../src/config.js'

const loads = vi.hoisted(() => ({ count: 0 }))

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>()
  return {
    ...actual,
    loadConfig: (...args: Parameters<typeof actual.loadConfig>) => {
      loads.count++
      return actual.loadConfig(...args)
    },
  }
})

import { dropDeniedRows, keepAllowedRows } from '../src/read_deny.js'

const FILES = 60
const rows = Array.from({ length: FILES }, (_, i) => ({ filePath: `/nowhere/proj/file_${String(i).padStart(3, '0')}.ts` }))

describe('a sweep over many files builds the read-rule check once', () => {
  it('dropDeniedRows loads the config once for FILES distinct files and keeps every allowed row', () => {
    loads.count = 0
    const kept = dropDeniedRows(rows, (r) => r.filePath)

    expect(kept).toHaveLength(FILES)
    expect(loads.count).toBe(1)
  })

  it('keepAllowedRows loads the config once for FILES distinct files and keeps every allowed row', () => {
    loads.count = 0
    const kept = keepAllowedRows(rows, (r) => r.filePath)

    expect(kept).toHaveLength(FILES)
    expect(loads.count).toBe(1)
  })
})
