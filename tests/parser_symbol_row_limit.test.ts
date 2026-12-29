/** Regression: the tree-sitter extractors and the structured ones (JSON, YAML, TOML, CSS, Markdown, Dockerfile) had no row limit, so one generated file could store a symbol row per entry without bound, while the regex adapters stop at 10,000. Provenance: HAND-DERIVED, each fixture is generated here (N declarations, one per line); 10,000 is the cap makeSymbolEmitter in src/languages/common.ts applies to the regex adapters. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { MAX_SYMBOLS_PER_FILE } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-row-limit-'))
})
afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function parse(name: string, text: string) {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, text)
  return parseFile(file)
}

const jsFile = (n: number): string => Array.from({ length: n }, (_, i) => `function f${i}() { return helper(${i}) }`).join('\n') + '\n'
const jsonFile = (n: number): string => JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [`key${i}`, i])))
const cssFile = (n: number): string => Array.from({ length: n }, (_, i) => `.c${i} { color: red }`).join('\n') + '\n'

describe('the row limit of one file', () => {
  it('is the 10,000 the regex adapters use', () => {
    expect(MAX_SYMBOLS_PER_FILE).toBe(10_000)
  })

  it('keeps every symbol of a tree-sitter file with 9,000', async () => {
    const r = await parse('nine.js', jsFile(9_000))
    expect(r.symbols.filter((s) => s.kind === 'function')).toHaveLength(9_000)
  })

  it('stops a tree-sitter file at the limit and keeps its refs', async () => {
    const r = await parse('many.js', jsFile(10_500))
    expect(r.symbols).toHaveLength(MAX_SYMBOLS_PER_FILE)
    expect(r.symbols[0]?.name).toBe('f0')
    expect(r.refs.length).toBeGreaterThanOrEqual(10_500)
  })

  it('stops a structured JSON file at the limit', async () => {
    const r = await parse('many.json', jsonFile(10_500))
    expect(r.symbols).toHaveLength(MAX_SYMBOLS_PER_FILE)
  })

  it('keeps every symbol of a structured JSON file with 9,000', async () => {
    const r = await parse('nine.json', jsonFile(9_000))
    expect(r.symbols).toHaveLength(9_000)
  })

  it('stops a structured CSS file at the limit', async () => {
    const r = await parse('many.css', cssFile(10_500))
    expect(r.symbols).toHaveLength(MAX_SYMBOLS_PER_FILE)
  })
})
