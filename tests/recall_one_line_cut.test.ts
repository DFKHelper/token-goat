/** Recall windows count rows, so one stored line of 60 KB came back whole for --head, --tail, a regex --grep and a bare recall. Without --full or --lines each row is cut like a grep row. Provenance: HAND-DERIVED the rows are built here; the 60 KB single-line body is tests/fixtures/gh_api/pulls_closed.json (CAPTURE per tests/fixtures/PROVENANCE.tsv). */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { _applyFiltersAndPrint } from '../src/cli_cached_output.js'
import { normalizePath } from '../src/paths.js'
import { runGrep } from '../src/read_commands.js'
import { GREP_MAX_LINE_CHARS } from '../src/tool_filters/helpers.js'

import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let stdout: string[]
let stderr: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  stdout = []
  stderr = []
  outSpy = spyOnWrite(process.stdout, stdout)
  errSpy = spyOnWrite(process.stderr, stderr)
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
})

const oneLine = readFileSync(path.join(__dirname, 'fixtures', 'gh_api', 'pulls_closed.json'), 'utf-8')
const ELIDED = /\[\d+ chars elided\]/

describe('recall cuts a one-line result to the part asked for', () => {
  it('fixture is one long row', () => {
    expect(oneLine.includes('\n')).toBe(false)
    expect(oneLine.length).toBeGreaterThan(GREP_MAX_LINE_CHARS * 10)
  })

  it('--head prints a cut row and names --full on stderr', () => {
    const printed = _applyFiltersAndPrint(oneLine, { head: '3' })
    expect(printed).toMatch(ELIDED)
    expect(printed.length).toBeLessThan(GREP_MAX_LINE_CHARS * 2)
    expect(stderr.join('')).toContain('--full')
  })

  it('--tail prints a cut row', () => {
    const printed = _applyFiltersAndPrint(oneLine, { tail: '2' })
    expect(printed).toMatch(ELIDED)
    expect(printed.length).toBeLessThan(GREP_MAX_LINE_CHARS * 2)
  })

  it('a bare recall prints a cut row', () => {
    const printed = _applyFiltersAndPrint(oneLine, {})
    expect(printed).toMatch(ELIDED)
    expect(printed.length).toBeLessThan(GREP_MAX_LINE_CHARS * 2)
  })

  it('a regex --grep keeps the text the regex matched inside the cut row', () => {
    const printed = _applyFiltersAndPrint(oneLine, { grep: String.raw`"number":\d+,"state":"closed","locked":false,"title":"[^"]*"` })
    expect(printed.length).toBeLessThan(GREP_MAX_LINE_CHARS * 2)
    expect(printed).toMatch(ELIDED)
    expect(printed).toContain('"number":')
  })

  it('--full prints every byte', () => {
    const printed = _applyFiltersAndPrint(oneLine, { full: true })
    expect(printed).toBe(oneLine)
    expect(stderr.join('')).not.toContain('chars elided')
  })

  it('--lines prints the row asked for whole', () => {
    const printed = _applyFiltersAndPrint(oneLine, { lines: '1-1' })
    expect(printed).toBe(oneLine)
  })

  it('rows of normal length stay as they are', () => {
    const text = Array.from({ length: 10 }, (_, i) => `row ${i} ${'y'.repeat(200)}`).join('\n')
    expect(_applyFiltersAndPrint(text, { head: '4' })).toBe(text.split('\n').slice(0, 4).join('\n'))
    expect(_applyFiltersAndPrint(text, {})).toBe(text)
  })
})

describe('token-goat grep with a regex cuts a long row around the real match', () => {
  let dir: string
  beforeEach(() => {
    dir = normalizePath(mkdtempSync(path.join(os.tmpdir(), 'tg-recall-cut-')))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the matched text and cuts the rest', () => {
    const file = path.join(dir, 'a.txt')
    writeFileSync(file, `${'x'.repeat(3000)} NEEDLE-4711 ${'z'.repeat(3000)}\n`, 'utf-8')
    expect(runGrep({ pattern: String.raw`NEEDLE-\d+`, path: file })).toBe(0)
    const printed = stdout.join('')
    expect(printed).toContain('NEEDLE-4711')
    expect(printed).toMatch(ELIDED)
    expect(printed.length).toBeLessThan(GREP_MAX_LINE_CHARS * 2)
  })
})
