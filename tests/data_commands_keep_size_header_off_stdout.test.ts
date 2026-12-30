// A data command prints its size line on stderr, so its stdout stays the data; a text command keeps the line on stdout. HAND-DERIVED: the document is generated here (about 45 KB under `big`), the 30,000-byte limit is the one withLargeResultHeader documents, and the expectation is that JSON.parse accepts what a pipe would receive.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { emitGuarded } from '../src/read_commands.js'
import { runJsonQuery, runYamlQuery } from '../src/read_structured_data.js'

const HEADER = /^\[token-goat: \d+ lines?, [\d,]+ bytes?/m

let dir: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-size-header-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function capture(fn: () => unknown): { out: string; err: string } {
  let out = ''
  let err = ''
  const ow = process.stdout.write.bind(process.stdout)
  const ew = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((out += typeof c === 'string' ? c : Buffer.from(c).toString('utf8')), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((err += typeof c === 'string' ? c : Buffer.from(c).toString('utf8')), true)) as typeof process.stderr.write
  try {
    fn()
    return { out, err }
  } finally {
    process.stdout.write = ow
    process.stderr.write = ew
  }
}

const BIG = Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`item${i}`, `value number ${i} with some plain words`]))

describe('a query over 30,000 bytes', () => {
  it('json-query prints plain JSON on stdout and the size line on stderr', () => {
    const file = path.join(dir, 'doc.json')
    writeFileSync(file, JSON.stringify({ big: BIG }))
    const r = capture(() => runJsonQuery({ file, path: 'big' }))
    expect(Buffer.byteLength(r.out, 'utf8')).toBeGreaterThan(30_000)
    expect(Object.keys(JSON.parse(r.out) as object)).toHaveLength(900)
    expect(r.err).toMatch(HEADER)
  })

  it('yaml-query prints plain JSON on stdout and the size line on stderr', () => {
    const file = path.join(dir, 'doc.yaml')
    writeFileSync(file, `big:\n${Object.entries(BIG).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`)
    const r = capture(() => runYamlQuery({ file, path: 'big' }))
    expect(Buffer.byteLength(r.out, 'utf8')).toBeGreaterThan(30_000)
    expect(Object.keys(JSON.parse(r.out) as object)).toHaveLength(900)
    expect(r.err).toMatch(HEADER)
  })
})

describe('the print chokepoint for a large result', () => {
  const text = 'a line of plain words\n'.repeat(2000)

  it.each(['json-query', 'yaml-query', 'xml-query', 'config-get'])('keeps the size line off stdout for %s', (command) => {
    const r = capture(() => emitGuarded(text, command))
    expect(r.out).not.toMatch(HEADER)
    expect(r.out.startsWith('a line of plain words')).toBe(true)
    expect(r.err).toMatch(HEADER)
  })

  it.each(['symbol', 'read', 'lines', 'diff'])('keeps the size line on stdout for the text command %s', (command) => {
    const r = capture(() => emitGuarded(text, command))
    expect(r.out).toMatch(HEADER)
    expect(r.err).not.toMatch(HEADER)
  })

  it('prints a result at or under the limit byte for byte on stdout for a data command', () => {
    const small = 'x'.repeat(100)
    const r = capture(() => emitGuarded(small, 'json-query'))
    expect(r.out).toBe(`${small}\n`)
    expect(r.err).toBe('')
  })
})
