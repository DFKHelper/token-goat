/** `json-query` printed a value of any size without a limit when it was not the root, and the outline note it prints for a root over the limit named `..<key>` (which searches every level) without the program name or quotes. Provenance: HAND-DERIVED. The document is generated here (about 270 KB under `big`, a few bytes under `small`) and the expectations are the contract in the brief: the printed command must run and return the one value, a big value must be bounded, a small one must print whole. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runConfigGet } from '../src/read_inspect.js'
import { runJsonQuery } from '../src/read_structured_data.js'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-query-big-'))
  file = path.join(dir, 'doc with space.json')
  const big = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`item${i}`, { value: i, note: 'plain words here' }]))
  writeFileSync(file, JSON.stringify({ big, small: { a: 1, b: 'two' } }))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function capture(fn: () => number): { out: string; err: string; code: number } {
  let out = ''
  let err = ''
  const ow = process.stdout.write.bind(process.stdout)
  const ew = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((out += typeof c === 'string' ? c : Buffer.from(c).toString('utf8')), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((err += typeof c === 'string' ? c : Buffer.from(c).toString('utf8')), true)) as typeof process.stderr.write
  try {
    const code = fn()
    return { out, err, code }
  } finally {
    process.stdout.write = ow
    process.stderr.write = ew
  }
}

describe('the outline note names a command that runs', () => {
  it('prints token-goat, the quoted file and a one-level key path for the root, and the command returns one value', () => {
    const root = capture(() => runJsonQuery({ file, path: '.' }))
    const m = /query one key with token-goat json-query (["'])(.+?)\1 (["'])(.+?)\3/.exec(root.out + root.err)
    expect(m, `no runnable command in: ${(root.out + root.err).slice(-300)}`).not.toBeNull()
    expect(m?.[2]).toBe(file)
    expect(m?.[4]).toBe('.<key>')
    const key = (m?.[4] ?? '').replace('<key>', 'small')
    const run = capture(() => runJsonQuery({ file: m?.[2] ?? '', path: key }))
    expect(run.code).toBe(0)
    expect(JSON.parse(run.out)).toEqual({ a: 1, b: 'two' })
  })

  it('keeps the parent path for a nested value', () => {
    const r = capture(() => runJsonQuery({ file, path: 'big', json: true }))
    expect(r.err).toContain('big.<key>')
    expect(r.err).not.toContain('..<key>')
  })
})

describe('one large value is bounded', () => {
  it('text mode caps a value under a key', () => {
    const r = capture(() => runJsonQuery({ file, path: 'big' }))
    expect(r.code).toBe(0)
    expect(r.out.length).toBeLessThan(120_000)
  })

  it('--json over the budget prints the outline, with the note on stderr', () => {
    const r = capture(() => runJsonQuery({ file, path: 'big', json: true }))
    expect(r.out.length).toBeLessThan(20_000)
    expect(r.err).toContain('print limit')
  })

  it('a value below the budget prints whole, in text and in --json', () => {
    const text = capture(() => runJsonQuery({ file, path: 'small' }))
    expect(JSON.parse(text.out)).toEqual({ a: 1, b: 'two' })
    expect(text.err).toBe('')
    const json = capture(() => runJsonQuery({ file, path: 'small', json: true }))
    expect(JSON.parse(json.out)).toEqual({ a: 1, b: 'two' })
    expect(json.err).toBe('')
  })

  it('config-get caps a value under a key', () => {
    const r = capture(() => runConfigGet({ file, key: 'big' }))
    expect(r.code).toBe(0)
    expect(r.out.length).toBeLessThan(120_000)
  })

  it('config-get prints a small value whole', () => {
    const r = capture(() => runConfigGet({ file, key: 'small' }))
    expect(JSON.parse(r.out)).toEqual({ a: 1, b: 'two' })
  })
})
