/** Regression: once a header's `#define` lines are indexed (tests/parser_cpp_macro_names.test.ts), a header with hundreds of them must not make its outline or skeleton hundreds of rows longer: the first 200 macro rows are listed and the rest are folded into one notice that names how to read a folded one. Provenance: the header text is HAND-DERIVED (one `#define` per line, as sqlite3.h writes its result codes), and the 200-row rule is the one in src/read_outline.ts. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runOutline, runSkeleton } from '../src/read_outline.js'

let TMP: string
let file: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-macro-fold-'))
  file = normalizePath(path.join(TMP, 'big.h'))
  const defines = Array.from({ length: 300 }, (_, i) => `#define BIG_CODE_${String(i).padStart(3, '0')} ${i}`)
  fs.writeFileSync(file, [...defines, 'int add(int a, int b);', ''].join('\n'))
  indexFileSync(file)
})
afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('a header with 300 definitions', () => {
  it('lists 200 macro rows and the function, and folds the other 100 in the outline', () => {
    const { text, code } = runOutline({ file })
    expect(code).toBe(0)
    expect(text.split('\n').filter((l) => l.includes('BIG_CODE_')).length).toBe(201)
    expect(text).toContain('  add  ')
    expect(text).toContain('Not listed: 100 more macros, because the outline lists the first 200.')
    expect(text).toContain('BIG_CODE_200')
  })

  it('folds them the same way in the skeleton', () => {
    const { text, code } = runSkeleton({ file })
    expect(code).toBe(0)
    expect(text.split('\n').filter((l) => l.includes('BIG_CODE_')).length).toBe(201)
    expect(text).toContain('Not listed: 100 more macros, because the skeleton lists the first 200.')
  })

  it('keeps every row in the json form', () => {
    const { text } = runOutline({ file, json: true })
    const payload = JSON.parse(text) as { items: Array<{ name: string }> }
    expect(payload.items.filter((i) => i.name.startsWith('BIG_CODE_')).length).toBe(300)
  })
})
