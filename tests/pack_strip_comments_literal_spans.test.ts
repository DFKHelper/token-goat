/** stripComments for literal forms whose `#` or `--` is text: Nix `''` strings, Ruby heredocs and quoted strings, Lua long brackets. Expectations are HAND-DERIVED from the Nix, Ruby and Lua syntax rules, not from the implementation. */
import { describe, expect, it } from 'vitest'

import { stripComments } from '../src/pack.js'

const cases: Array<[string, string, string, string]> = [
  // [label, file, input, expected]
  ["Nix: ''$ escape keeps a # line inside the string", 'a.nix', "x = ''\n  ''$ a\n# keep\n'';  # c\n", "x = ''\n  ''$ a\n# keep\n'';\n"],
  ["Nix: ''' escape keeps a # line inside the string", 'a.nix', "x = ''\n  '''\n# keep\n'';  # c\n", "x = ''\n  '''\n# keep\n'';\n"],
  ["Nix: ''\\ escape keeps a # line inside the string", 'a.nix', `x = ''\n  ''\\\n# keep\n'';  # c\n`, `x = ''\n  ''\\\n# keep\n'';\n`],
  ["Nix: '' inside a # comment opens no string", 'a.nix', "# it''s\nx = 1 # real\ny = ''a''\n", "\nx = 1\ny = ''a''\n"],
  ["Nix: '' inside a double-quoted string opens no string", 'a.nix', `x = "a''b"  # c\ny = ''z''\n`, `x = "a''b"\ny = ''z''\n`],
  ["Nix: apostrophe inside a string does not hide a real comment", 'a.nix', "x = ''\n  don't\n'';  # real\n", "x = ''\n  don't\n'';\n"],
  ["Nix: comments between and after literals still go", 'a.nix', "x = ''a''  # c1\ny = ''\n  # kept\n''  # c2\n", "x = ''a''\ny = ''\n  # kept\n''\n"],
  ['Ruby: heredoc opener with code after the tag keeps its body', 'a.rb', 'foo(<<~SQL, x)\n  # not a comment\nSQL\n', 'foo(<<~SQL, x)\n  # not a comment\nSQL\n'],
  ['Ruby: CRLF heredoc keeps its body', 'a.rb', 'text = <<~EOS\r\n  # not a comment\r\nEOS\r\n', 'text = <<~EOS\r\n  # not a comment\r\nEOS\r\n'],
  ['Ruby: lowercase heredoc tag keeps its body', 'a.rb', 'text = <<~eos\n  # keep\neos\n', 'text = <<~eos\n  # keep\neos\n'],
  ['Ruby: comment after a heredoc opener with code still goes', 'a.rb', 'foo(<<~SQL, x)  # real\n  # body\nSQL\n', 'foo(<<~SQL, x)\n  # body\nSQL\n'],
  ['Ruby: <<TAG inside a comment opens no heredoc', 'a.rb', '# see <<EOS\nx = 1 # c\nEOS\n', '\nx = 1\nEOS\n'],
  [
    'Ruby: many unterminated << openers still cut each comment',
    'a.rb',
    Array.from({ length: 2000 }, () => 'x <<A # c').join('\n') + '\n',
    Array.from({ length: 2000 }, () => 'x <<A').join('\n') + '\n',
  ],
  [
    'Lua: unclosed --[[ falls back to a line comment and keeps later lines',
    'a.lua',
    Array.from({ length: 2000 }, () => '--[[ x').join('\n') + '\ny = 2\n',
    '\n'.repeat(2000) + 'y = 2\n',
  ],
]

describe('pack --strip-comments literal spans', () => {
  it.each(cases)('%s', (_label, file, input, expected) => {
    expect(stripComments(input, file)).toBe(expected)
  })
})
