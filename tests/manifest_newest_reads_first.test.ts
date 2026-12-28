/** The compaction manifest must list the newest reads first and must not load every stored output to print a few rows. Provenance: HAND-DERIVED. Entries use the shape recordFileRead and recordSymbolRead store; the expected order is computed from the stamps given here, independent of the code. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loads = vi.hoisted(() => ({ ids: [] as string[], storedAt: new Map<string, number>() }))

vi.mock('../src/bash_output_cache.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    getBashOutput: (id: string) => {
      loads.ids.push(id)
      return { id, command: `cmd-${id}`, output: 'x', exitCode: 0, storedAt: loads.storedAt.get(id) ?? 1, sizeBytes: 1 }
    },
  }
})

import { buildManifest } from '../src/manifest.js'
import { exportSessionState, importSessionState, recordSymbolRead, getSessionFiles, type FileEntry, type SerializedSession } from '../src/session.js'

const EMPTY_STATE = JSON.parse(JSON.stringify(exportSessionState()))

beforeEach(() => {
  loads.ids.length = 0
  loads.storedAt.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
})

function readEntry(i: number): FileEntry {
  return { path: `/proj/read-${String(i).padStart(3, '0')}.ts`, readCount: 1, lastReadAt: 1_000_000 + i, wasEdited: false, sizeBytes: 10 }
}

function symbolEntry(i: number): FileEntry {
  return { path: `/proj/sym-${String(i).padStart(3, '0')}.ts`, readCount: 0, lastReadAt: 1_000_000 + i, wasEdited: false, sizeBytes: 10, symbols_read: ['s'] }
}

function sessionWith(files: FileEntry[], extra: Partial<SerializedSession> = {}): SerializedSession {
  return { files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [], ...extra }
}

describe('newest reads first', () => {
  it('lists the newest read files first when more were read than the row cap', () => {
    importSessionState(sessionWith(Array.from({ length: 60 }, (_, i) => readEntry(i))))
    const text = buildManifest('sid-read-order')
    expect(text).toContain('read-059.ts')
    expect(text).not.toContain('read-000.ts')
    expect(text.indexOf('read-059.ts')).toBeLessThan(text.indexOf('read-058.ts'))
  })

  it('lists the newest surgically read files first', () => {
    importSessionState(sessionWith(Array.from({ length: 60 }, (_, i) => symbolEntry(i))))
    const text = buildManifest('sid-symbol-order')
    expect(text).toContain('sym-059.ts')
    expect(text).not.toContain('sym-000.ts')
    expect(text.indexOf('sym-059.ts')).toBeLessThan(text.indexOf('sym-058.ts'))
  })

  it('a symbol read of a symbol-only file moves it to the newest, even for a symbol it already held', () => {
    importSessionState(sessionWith([symbolEntry(1)]))
    vi.spyOn(Date, 'now').mockReturnValue(5_000_000)
    recordSymbolRead('/proj/sym-001.ts', 's')
    expect(getSessionFiles().get('/proj/sym-001.ts')?.lastReadAt).toBe(5_000_000)
    vi.spyOn(Date, 'now').mockReturnValue(6_000_000)
    recordSymbolRead('/proj/sym-001.ts', 'other')
    expect(getSessionFiles().get('/proj/sym-001.ts')?.lastReadAt).toBe(6_000_000)
  })

  it('a symbol read leaves the read time of a file that was read whole alone', () => {
    importSessionState(sessionWith([readEntry(1)]))
    vi.spyOn(Date, 'now').mockReturnValue(5_000_000)
    recordSymbolRead('/proj/read-001.ts', 'fn')
    expect(getSessionFiles().get('/proj/read-001.ts')?.lastReadAt).toBe(1_000_001)
  })
})

describe('SAFE_TO_DISCARD stops loading when its rows are full', () => {
  function outputs(n: number): [string, string][] {
    return Array.from({ length: n }, (_, i) => [`h${i}`, `id${i}`] as [string, string])
  }

  it('loads only about the rows it prints, newest first, not every stored output', () => {
    importSessionState(sessionWith([], { bashOutputs: outputs(300) }))
    const text = buildManifest('sid-safe-bound')
    expect(loads.ids.length).toBeLessThanOrEqual(45)
    expect(loads.ids[0]).toBe('id299')
    expect(text).toContain('cmd-id299')
    expect(text).not.toContain('cmd-id000')
  })

  it('does not claim an exact total when it stopped early', () => {
    importSessionState(sessionWith([], { bashOutputs: outputs(300) }))
    const text = buildManifest('sid-safe-total')
    expect(text).not.toContain('SAFE_TO_DISCARD (300 items')
    expect(text).toContain('SAFE_TO_DISCARD (at least 40 items')
    expect(text).toContain('Other cached bash outputs (40+):')
  })

  it('keeps the exact total when every output was read', () => {
    importSessionState(sessionWith([], { bashOutputs: outputs(3) }))
    const text = buildManifest('sid-safe-exact')
    expect(text).toContain('SAFE_TO_DISCARD (3 items')
    expect(text).toContain('Other cached bash outputs (3):')
  })

  it('loads each output once and skips those stored before the last compaction', () => {
    for (let i = 0; i < 10; i++) loads.storedAt.set(`id${i}`, i < 6 ? 100 : 900)
    importSessionState(sessionWith([], { bashOutputs: outputs(10), compactedAt: 500 }))
    const text = buildManifest('sid-safe-compacted')
    expect(text).toContain('Other cached bash outputs (4):')
    expect(text).not.toContain('cmd-id005')
    expect(loads.ids.filter((id) => id === 'id9')).toHaveLength(1)
    expect(loads.ids.length).toBeLessThanOrEqual(5)
  })

  it('loads a superseded rerun once', () => {
    importSessionState(sessionWith([], { bashOutputs: outputs(2), bashReruns: ['h1'] }))
    const text = buildManifest('sid-safe-rerun')
    expect(text).toContain('Superseded reruns (1):')
    expect(loads.ids.filter((id) => id === 'id1')).toHaveLength(1)
  })
})
