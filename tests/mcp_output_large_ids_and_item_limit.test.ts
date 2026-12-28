/** mcp-output --json-query kept ids above 2^53 only by luck (plain JSON.parse rounds them) and ignored --head and --tail when the query returned one array. Provenance: HAND-DERIVED the stored results are written here; the id 1234567890123456789 is above 2^53 (9007199254740992) and JSON.parse turns it into 1234567890123456800. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdMcpOutput } from '../src/cli_cached_output.js'
import { normalizePath } from '../src/paths.js'

import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let dir: string
let stdout: string[]
let stderr: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  dir = normalizePath(mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-out-')))
  stdout = []
  stderr = []
  outSpy = spyOnWrite(process.stdout, stdout)
  errSpy = spyOnWrite(process.stderr, stderr)
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
  rmSync(dir, { recursive: true, force: true })
})

function stored(text: string): string {
  const file = path.join(dir, 'stored.txt')
  writeFileSync(file, text, 'utf-8')
  return file
}

const BIG = '1234567890123456789'

describe('mcp-output --json-query keeps ids above 2^53', () => {
  it('a fanned query on plain JSON', () => {
    cmdMcpOutput(undefined, { file: stored(`{"values":[{"id":${BIG}},{"id":2}]}`), jsonQuery: 'values[*].id' })
    expect(stdout.join('')).toContain(BIG)
  })

  it('a single value on JSON wrapped in the stored notice and fence', () => {
    const wrapped = `[token-goat: compressed]\n<untrusted-tool-output>\n{"values":[{"id":${BIG}}]}\n</untrusted-tool-output>`
    cmdMcpOutput(undefined, { file: stored(wrapped), jsonQuery: 'values[0].id', json: true })
    expect(stdout.join('')).toContain(BIG)
  })

  it('JSON inside a fenced code block', () => {
    const fenced = 'Result:\n```json\n{"values":[{"id":' + BIG + '}]}\n```\n'
    cmdMcpOutput(undefined, { file: stored(fenced), jsonQuery: 'values[*].id' })
    expect(stdout.join('')).toContain(BIG)
  })
})

describe('mcp-output --json-query honours the item limit on one array', () => {
  const eleven = JSON.stringify({ files: Array.from({ length: 11 }, (_, i) => `f${i + 1}`) })

  it('--head 1 prints one item and says how many were left out', () => {
    cmdMcpOutput(undefined, { file: stored(eleven), jsonQuery: 'files', head: '1' })
    const printed = stdout.join('')
    expect(printed).toContain('f1')
    expect(printed).not.toContain('f2')
    expect(printed).toContain('10 more items elided')
  })

  it('--head 1 --json caps the items and reports the total', () => {
    cmdMcpOutput(undefined, { file: stored(eleven), jsonQuery: 'files', head: '1', json: true })
    const parsed = JSON.parse(stdout.join('')) as { items: string[]; truncated: boolean; totalCount: number }
    expect(parsed).toEqual({ items: ['f1'], truncated: true, totalCount: 11 })
  })

  it('--tail 2 prints the last two items', () => {
    cmdMcpOutput(undefined, { file: stored(eleven), jsonQuery: 'files', tail: '2' })
    const printed = stdout.join('')
    expect(printed).toContain('f10')
    expect(printed).toContain('f11')
    expect(printed).not.toContain('f9')
    expect(printed).toContain('9 more items elided')
  })

  it('no limit prints every item whole', () => {
    cmdMcpOutput(undefined, { file: stored(eleven), jsonQuery: 'files', json: true })
    expect(stdout.join('')).toContain('f11')
    expect(stdout.join('')).toContain('f1')
  })
})
