/** Provenance: HAND-DERIVED. Rust attributes and JSON string escapes (RFC 8259 section 7) are computed from the language rules, never from the extractor. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'
import { extractJsonSymbols } from '../src/parser_structured.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rust-attr-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function rustBody(source: string, name: string): Promise<string | undefined> {
  const file = path.join(TMP, 'a.rs')
  fs.writeFileSync(file, source)
  const result = await parseFile(file)
  return result.symbols.find((s) => s.name === name)?.body
}

describe('Rust attribute body', () => {
  it('keeps an attribute and its item on one line as one line', async () => {
    expect(await rustBody('#[derive(Debug)] struct Widget { x: i32 }\n', 'Widget')).toBe('#[derive(Debug)] struct Widget { x: i32 }')
  })

  it('keeps an attribute on its own line above the item', async () => {
    expect(await rustBody('#[derive(Debug)]\nstruct Widget { x: i32 }\n', 'Widget')).toBe('#[derive(Debug)]\nstruct Widget { x: i32 }')
  })

  it('keeps two attributes, one beside the item and one above it', async () => {
    expect(await rustBody('#[derive(Debug)]\n#[repr(C)] struct Widget { x: i32 }\n', 'Widget')).toBe(
      '#[derive(Debug)]\n#[repr(C)] struct Widget { x: i32 }',
    )
  })
})

describe('JSON key escapes', () => {
  const names = (raw: string): string[] => extractJsonSymbols(raw, 'a.json').map((s) => s.name)

  it('decodes an escaped quote', () => {
    expect(names('{"a\\"b": 1}')).toEqual(['a"b'])
  })

  it('decodes a unicode escape', () => {
    expect(names('{"\\u0041bc": 1}')).toEqual(['Abc'])
  })

  it('keeps a key with an escaped line break on one line', () => {
    const [name] = names('{"a\\nb": 1}')
    expect(name).toBe('a\\nb')
    expect(name).not.toMatch(/[\r\n]/)
  })

  it('keeps today\'s result for a bad escape', () => {
    expect(names('{"a\\qb": 1}')).toEqual(['aqb'])
  })

  it('leaves a plain key alone', () => {
    expect(names('{"plain": 1}')).toEqual(['plain'])
  })
})
