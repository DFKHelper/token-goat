/** stripComments keeps a JS/TS regex literal whole, and leaves string and regex text alone in every C-style language. */
import { describe, expect, it } from 'vitest'

import { stripComments } from '../src/pack.js'

// PROVENANCE: HAND-DERIVED. Each input is written by hand to hold the shape named in its label; each expected text is the input with only the trailing comment removed.
const jsCases: Array<[string, string, string]> = [
  ['a regex holding // keeps its tail', 'const r = /https?:\\/\\//.test(u) // c\nnext()\n', 'const r = /https?:\\/\\//.test(u)\nnext()\n'],
  ['a regex holding a bare // inside a class keeps its tail', 'const r = /[//]x/g; // c\nnext()\n', 'const r = /[//]x/g;\nnext()\n'],
  ['a regex holding a quote does not open a string', "const r = /\"/g // c\nconst s = 'a // b'\n", "const r = /\"/g\nconst s = 'a // b'\n"],
  ['a regex holding an apostrophe does not open a string', "const r = /'/g // c\nconst s = \"x // y\" // d\n", "const r = /'/g\nconst s = \"x // y\"\n"],
  ['a slash inside a character class does not close the regex', 'const r = /[/]+\\/\\//g // c\nnext()\n', 'const r = /[/]+\\/\\//g\nnext()\n'],
  ['a division followed by a comment still loses the comment', 'const q = a / b // c\nnext()\n', 'const q = a / b\nnext()\n'],
  ['a division in parentheses then a comment', 'const q = (a + 1) / 2 // c\n', 'const q = (a + 1) / 2\n'],
  ['a template literal holding a URL stays whole', 'const u = `https://x.io/a` // c\n', 'const u = `https://x.io/a`\n'],
  ['a regex after return', 'function f(s) {\n  return /\\/\\/x/.test(s) // c\n}\n', 'function f(s) {\n  return /\\/\\/x/.test(s)\n}\n'],
]

describe('stripComments tracks JS and TS regex literals', () => {
  for (const ext of ['.ts', '.js']) {
    for (const [label, input, expected] of jsCases) {
      it(`${ext}: ${label}`, () => {
        expect(stripComments(input, `a${ext}`)).toBe(expected)
      })
    }
  }
})

// PROVENANCE: HAND-DERIVED. A `/` directly after `<` is the start of a JSX closing tag (`</div>`), never a regex; with a space (`a < /re/`) it still opens one. Each expected text is the input with only the comment removed.
const jsxCases: Array<[string, string, string]> = [
  ['a one-line comment after a closing tag', 'const a = <div>x</div> {/* note */}\nnext()\n', 'const a = <div>x</div> {}\nnext()\n'],
  ['a comment that starts after a closing tag and ends on a later line', 'const a = <div>x</div> {/* note\n  more */}\nnext()\n', 'const a = <div>x</div> {\n}\nnext()\n'],
  ['a // comment after a closing tag', 'const a = <p>x</p> // note\nnext()\n', 'const a = <p>x</p>\nnext()\n'],
  ['a spaced less-than still opens a regex that holds //', 'const t = a < /x\\/\\//.exec(s) // c\nnext()\n', 'const t = a < /x\\/\\//.exec(s)\nnext()\n'],
]

describe('stripComments reads a closing JSX tag as a tag, not a regex', () => {
  for (const ext of ['.tsx', '.jsx']) {
    for (const [label, input, expected] of jsxCases) {
      it(`${ext}: ${label}`, () => {
        expect(stripComments(input, `a${ext}`)).toBe(expected)
      })
    }
  }
})

// PROVENANCE: HAND-DERIVED. A file of strings and regexes holding no comment must come back byte for byte, in each language that shares the C-style path.
const codeFile = [
  'const a = "http://x.io/a"',
  "const b = 'it // is'",
  'const c = `u: https://y.io`',
  'const d = /a\\/\\/b["\']/g',
  'const e = x / y / z',
  '',
].join('\n')

describe('stripComments leaves strings and regexes untouched in C-style languages', () => {
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.java', '.go', '.c', '.cs', '.kt', '.rs', '.swift', '.dart']) {
    it(`${ext}: no comment, no change`, () => {
      expect(stripComments(codeFile, `a${ext}`)).toBe(codeFile)
    })
  }
})
