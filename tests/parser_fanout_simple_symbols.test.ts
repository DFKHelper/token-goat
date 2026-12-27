// Provenance: HAND-DERIVED. The thresholds come from fanOutElidesBodies in src/constants.ts (names * declaration chars > 128 KiB); the source text is built here, not captured.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SYMBOL_BODY_CHAR_CAP } from '../src/constants.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fanout-simple-'))
})

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('extractSimpleSymbols: one declaration naming many symbols', () => {
  it('empties the stored bodies when names times declaration size passes the body cap', async () => {
    const count = 400
    const names = Array.from({ length: count }, (_, i) => `Alias${String(i).padStart(4, '0')}`)
    const text = `typedef int ${names.join(', ')};\n`
    expect(count * text.length).toBeGreaterThan(SYMBOL_BODY_CHAR_CAP)
    const file = path.join(TMP, 'many.c')
    fs.writeFileSync(file, text)
    const result = await parseFile(file)
    const found = result.symbols.filter((s) => s.name.startsWith('Alias'))
    expect(found.length).toBe(count)
    expect(found.every((s) => s.body === '')).toBe(true)
  })

  it('keeps the body when the same shape stays under the cap', async () => {
    const file = path.join(TMP, 'few.c')
    fs.writeFileSync(file, 'typedef int One, Two;\n')
    const result = await parseFile(file)
    const found = result.symbols.filter((s) => s.name === 'One' || s.name === 'Two')
    expect(found.length).toBe(2)
    expect(found.every((s) => s.body.includes('typedef int One, Two'))).toBe(true)
  })
})
