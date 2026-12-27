/** The output-stripped notebook a pre-read hook serves in place of a Read must respect the inline cap that other refusals use, cut at a line with a runnable command for the rest. HAND-DERIVED: the notebooks are built in the test from the nbformat 4 cell layout, not captured from a notebook run. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { INLINE_SYMBOL_MAX_BYTES } from '../src/constants.js'
import { PREIMAGE_READ_MAX_BYTES, preReadHandler } from '../src/hooks_read.js'
import { invalidateConfigCache } from '../src/config.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const readsOf = vi.hoisted(() => ({ watch: null as string | null, count: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (readsOf.watch !== null && typeof p === 'string' && path.resolve(p) === readsOf.watch) readsOf.count++
    return (actual.readFileSync as (...args: unknown[]) => unknown)(p, ...rest)
  }) as typeof actual.readFileSync
  return { ...actual, readFileSync, default: { ...actual, readFileSync } }
})

const tmpDirs: string[] = []

/** One code cell per entry; each output is `outputChars` long, so the stripped savings clear NB_STRIP_MIN_SAVINGS (4096) when it is set high enough. */
function notebookText(cellCount: number, sourceLinesPerCell: number, tail: string, outputChars: number): string {
  const cells = []
  for (let i = 0; i < cellCount; i++) {
    const source = Array.from({ length: sourceLinesPerCell }, (_, n) => `value_${i}_${n} = ${n}\n`)
    if (i === cellCount - 1) source.push(tail)
    cells.push({
      cell_type: 'code',
      execution_count: i + 1,
      metadata: {},
      source,
      outputs: [{ output_type: 'stream', name: 'stdout', text: ['o'.repeat(outputChars)] }],
    })
  }
  return JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1)
}

function writeNotebook(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nb-cap-'))
  tmpDirs.push(dir)
  const file = path.join(dir, 'analysis.ipynb')
  fs.writeFileSync(file, content)
  return file
}

function readEvent(filePath: string) {
  return makeHookEvent({ toolName: 'Read', toolInput: { file_path: filePath }, sessionId: 'test' })
}

beforeEach(() => {
  clearModuleCaches()
  invalidateConfigCache()
})

afterEach(() => {
  clearModuleCaches()
  invalidateConfigCache()
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('preReadHandler serves an output-stripped notebook under the inline cap', () => {
  it('cuts a notebook whose stripped form is over the cap at a line, with a Read command for the rest', async () => {
    const file = writeNotebook(notebookText(15, 60, 'TAIL_CELL_MARKER = 1', 1000))

    const result = await preReadHandler(readEvent(file))

    expect(result.hookType, 'a stripped notebook over the savings floor is still denied').toBe('deny')
    if (result.hookType !== 'deny') return
    expect(result.message, 'the head of the notebook is served').toContain('value_0_0 = 0')
    expect(result.message, 'the cell past the cap is not inlined').not.toContain('TAIL_CELL_MARKER')
    expect(result.message, 'the cut names the withheld lines and a runnable Read for them').toMatch(/withheld from the stripped notebook -- Read ".*stripped\.ipynb" with offset=\d+, limit=\d+/)
    expect(Buffer.byteLength(result.message, 'utf8'), 'the inlined body stays under the inline cap plus the notice').toBeLessThan(INLINE_SYMBOL_MAX_BYTES + 2048)
  })

  it('cuts the same notebook on a Copilot CLI payload, where view arrives remapped to Read', async () => {
    // FORMAT-DERIVED: the Copilot shim (src/bridges/copilot_cli.ts header) remaps view to Read with file_path, so the handler sees this shape.
    const file = writeNotebook(notebookText(15, 60, 'TAIL_CELL_MARKER = 1', 1000))

    const result = await preReadHandler(makeHookEvent({ toolName: 'Read', toolInput: { file_path: file }, sessionId: 'test', raw: { _tg_harness: 'copilot_cli' } }))

    expect(result.hookType).toBe('deny')
    if (result.hookType !== 'deny') return
    expect(result.message, 'the cell past the cap is not inlined on Copilot').not.toContain('TAIL_CELL_MARKER')
    expect(result.message, 'the Copilot cut names a runnable Read').toMatch(/withheld from the stripped notebook -- Read ".*stripped\.ipynb" with offset=\d+, limit=\d+/)
  })

  it('still serves a small stripped notebook whole', async () => {
    const file = writeNotebook(notebookText(2, 3, 'SMALL_TAIL_MARKER = 1', 3000))

    const result = await preReadHandler(readEvent(file))

    expect(result.hookType).toBe('deny')
    if (result.hookType !== 'deny') return
    expect(result.message, 'a notebook under the cap is inlined to its last cell').toContain('SMALL_TAIL_MARKER = 1')
    expect(result.message, 'a notebook under the cap gets no cut notice').not.toContain('withheld from the stripped notebook')
  })
})

describe('preReadHandler reads no notebook over the preimage cap', () => {
  // HAND-DERIVED: a one-cell nbformat 4 notebook padded through its output text to land a chosen distance from the cap.
  const sizedNotebook = (delta: number): string => {
    const base = notebookText(1, 1, 'SIZED_MARKER = 1', 0).length
    return notebookText(1, 1, 'SIZED_MARKER = 1', PREIMAGE_READ_MAX_BYTES + delta - base)
  }

  it('strips a notebook just under the cap', () => {
    const file = writeNotebook(sizedNotebook(-64))
    expect(fs.statSync(file).size).toBeLessThanOrEqual(PREIMAGE_READ_MAX_BYTES)
    expect(preReadHandler(readEvent(file)).hookType).toBe('deny')
  })

  it('falls through, with no error, on a notebook just over the cap', () => {
    const file = writeNotebook(sizedNotebook(64))
    expect(fs.statSync(file).size).toBeGreaterThan(PREIMAGE_READ_MAX_BYTES)
    const result = preReadHandler(readEvent(file))
    expect(result.hookType === 'deny' ? result.message : '', 'no stripped notebook is served').not.toContain('stripped')
  })

  it('never reads the bytes of a notebook over the cap', () => {
    const file = writeNotebook(sizedNotebook(64))
    readsOf.watch = path.resolve(file)
    readsOf.count = 0
    try {
      preReadHandler(readEvent(file))
      expect(readsOf.count).toBe(0)
    } finally {
      readsOf.watch = null
    }
  })
})
