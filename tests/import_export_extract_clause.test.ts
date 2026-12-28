/** A JS/TS `export` or `import` clause ends at the first character that cannot be part of one, so reading imports costs the size of the file and a query in a template string is no import. Provenance: HAND-DERIVED from the ECMAScript module grammar (https://tc39.es/ecma262/#sec-modules): a module item is an `import` or `export` declaration, and `export const x = ...`, `export default function (...)` and a template literal hold no `from` clause of their own. The 120,000-line size is set from a measurement of the old pattern (2.9 s at 20,000 lines, 36 s at 70,000, S/report_401_P52.md bug 7), so the old form cannot finish it inside the test's own limit; no clock is read. */
import { describe, expect, it } from 'vitest'

import { extractImports } from '../src/import_export_extract.js'

describe('extractImports on import and export clauses', () => {
  it('finds no import in a query written inside a template string after an export', () => {
    const src = 'export const q = sql`select id from "users"`\nexport const r = 1\n'
    expect(extractImports(src, '.ts')).toEqual([])
  })

  it('still finds an import clause that spans many lines', () => {
    const names = Array.from({ length: 40 }, (_, i) => `  name${i},`).join('\n')
    const src = `import {\n${names}\n} from './wide.js'\nimport def, * as ns from "./other.js"\nexport * from './all.js'\nexport { a as b } from './re.js'\n`
    expect(extractImports(src, '.ts')).toEqual(['./wide.js', './other.js', './all.js', './re.js'])
  })

  it.each([
    ['a round bracket', '// the note (old)'],
    ['a semicolon', '/* one; two */'],
    ['a backtick', '// uses `z`'],
    ['a quote', "// it's here"],
    ['the word import', '/* for import\n  only */'],
  ])('finds a clause whose comment holds %s', (_what, comment) => {
    expect(extractImports(`import {\n  a, ${comment}\n  b,\n} from './noted.js'\n`, '.ts')).toEqual(['./noted.js'])
  })

  it('keeps the order of an ordinary file and the clauses of each kind', () => {
    const src = [
      "import type { T } from './types.js'",
      "import './side.js'",
      'export const k = 1',
      "const lazy = import('./lazy.js')",
      "const cjs = require('./cjs.js')",
      "export type { U } from './u.js'",
      '',
    ].join('\n')
    expect(extractImports(src, '.ts')).toEqual(['./types.js', './side.js', './lazy.js', './cjs.js', './u.js'])
  })

  it('stops a clause at the next statement word, so an export before an import does not borrow its path', () => {
    const src = "export default class A {}\nimport { b } from './b.js'\n"
    expect(extractImports(src, '.ts')).toEqual(['./b.js'])
  })

  it('reads 120000 export lines that hold no quote in one pass', () => {
    expect(extractImports('export const K = 1\n'.repeat(120000), '.ts')).toEqual([])
  })

  it('reads 120000 bare export words with no punctuation in one pass', () => {
    const src = "import { z } from './z.js'\n" + 'export a\n'.repeat(120000)
    expect(extractImports(src, '.ts')).toEqual(['./z.js'])
  })

  it('reads one long clause with no terminator in one pass', () => {
    const src = 'export ' + 'word '.repeat(100000) + "from './late.js'\n"
    expect(extractImports(src, '.ts')).toEqual(['./late.js'])
  })
})
