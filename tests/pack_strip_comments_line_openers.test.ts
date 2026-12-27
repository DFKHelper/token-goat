/** stripComments where an opener sits in the wrong place: a block opener after a line-comment marker, and a single quote that never closes on its line. Expectations are HAND-DERIVED from the C-family, shell and SQL lexical rules (a `//` comment runs to the end of the line, so a slash-star after it opens nothing; a single-quoted string ends at its line end except after a backslash, in shell and in SQL). */
import { describe, expect, it } from 'vitest'

import { stripComments } from '../src/pack.js'

const cases: Array<[string, string, string, string]> = [
  // [label, file, input, expected]
  ['block opener after // keeps the code below it', 'a.ts', '// matches src/*.ts files\nexport const a = 1\n/** doc */\nexport const b = 2\n', '\nexport const a = 1\n\nexport const b = 2\n'],
  ['block opener after code and // keeps the code below it', 'a.rs', 'let a = 1; // see */* here\nlet b = 2;\n/* c */\nlet d = 3;\n', 'let a = 1;\nlet b = 2;\n\nlet d = 3;\n'],
  ['a // inside a block comment does not hide a second block comment on the line', 'a.ts', '/* a // b */ /* c */\ncode\n', ' \ncode\n'],
  ['a // inside a string does not hide a block comment after it', 'a.ts', 'const u = "http://x" /* c */\nconst b = 2\n', 'const u = "http://x" \nconst b = 2\n'],
  ['a block comment after code still goes', 'a.ts', 'a = 1 /* c */\nb = 2\n', 'a = 1 \nb = 2\n'],
  ['a block comment spanning lines still goes', 'a.go', 'a := 1\n/* x\ny */\nb := 2\n', 'a := 1\n\n\nb := 2\n'],
  ['JSX text with an apostrophe leaves the next line whole', 'a.tsx', "<p>Don't</p>\nexport const u = 'http://a/b'\n", "<p>Don't</p>\nexport const u = 'http://a/b'\n"],
  ['a Rust lifetime does not hide a comment on the next line', 'a.rs', "impl Foo<'a> {\n    let n = 1; // note\n}\n", "impl Foo<'a> {\n    let n = 1;\n}\n"],
  ['a JS single quote continued by a backslash stays open across the line', 'a.js', "const s = 'abc\\\n// keep'\nconst t = 1 // c\n", "const s = 'abc\\\n// keep'\nconst t = 1\n"],
  ['a Dart triple-single-quoted string stays open across lines', 'a.dart', "var s = '''a\n// keep\n''';\nvar t = 1; // c\n", "var s = '''a\n// keep\n''';\nvar t = 1;\n"],
  ['a Python triple-single-quoted string stays open across lines', 'a.py', "x = '''a\n# keep\n'''\ny = 1  # c\n", "x = '''a\n# keep\n'''\ny = 1\n"],
  ['a CRLF line continued by a backslash keeps the string open', 'a.js', "const s = 'abc\\\r\n// keep'\r\nconst t = 1 // c\r\n", "const s = 'abc\\\r\n// keep'\r\nconst t = 1\r\n"],
  ['a shell single-quoted string stays open across lines', 'a.sh', "echo 'a\n# keep\nb'\nx # c\n", "echo 'a\n# keep\nb'\nx\n"],
  ['a SQL single-quoted string stays open across lines', 'a.sql', "select 'a\n-- keep\nb' -- c\n", "select 'a\n-- keep\nb'\n"],
]

describe('pack --strip-comments openers', () => {
  it.each(cases)('%s', (_label, file, input, expected) => {
    expect(stripComments(input, file)).toBe(expected)
  })
})
