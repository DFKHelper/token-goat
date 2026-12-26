/** stripComments for R, Ruby, Nix, Perl and Lua: cut a comment, keep its code; keep literals whole. */
import { describe, expect, it } from 'vitest'

import { stripComments } from '../src/pack.js'

const cases: Array<[string, string, string, string]> = [
  // [label, file, input, expected]
  ['R: trailing comment goes, code stays', 'a.r', 'x <- 1  # set x\ny <- 2\n', 'x <- 1\ny <- 2\n'],
  ['R: # inside a double-quoted string stays', 'a.r', 'x <- "a # b"  # c\n', 'x <- "a # b"\n'],
  ['R: # inside a raw string stays', 'a.r', 'x <- r"(a # b)"  # c\n', 'x <- r"(a # b)"\n'],
  ['Ruby: trailing comment goes', 'a.rb', 'puts 1 # note\n', 'puts 1\n'],
  ['Ruby: #{x} interpolation inside a string stays', 'a.rb', 'puts "#{x}"  # c\n', 'puts "#{x}"\n'],
  ['Ruby: heredoc body line that starts with # stays', 'a.rb', 'text = <<~EOS\n  # not a comment\nEOS\n', 'text = <<~EOS\n  # not a comment\nEOS\n'],
  ["Nix: # inside a multi-line '' string stays", 'a.nix', "x = ''\n  # kept\n'';  # c\n", "x = ''\n  # kept\n'';\n"],
  ['Perl: trailing comment goes, $#array stays', 'a.pl', 'my $n = $#arr; # c\n', 'my $n = $#arr;\n'],
  ['Perl: # inside a m/.../ pattern stays', 'a.pl', 'if ($x =~ m/a # b/) { 1 } # c\n', 'if ($x =~ m/a # b/) { 1 }\n'],
  ['Lua: trailing -- comment goes', 'a.lua', 'x = 1 -- c\n', 'x = 1\n'],
  ['Lua: --[[ ]] block comment goes, its newline kept', 'a.lua', '--[[ block\nmore ]]\ny = 2\n', '\n\ny = 2\n'],
  ['Lua: --[==[ ]==] block comment goes, its newlines kept', 'a.lua', '--[==[ a\n]] still\n]==]\ny = 2\n', '\n\n\ny = 2\n'],
  ['Lua: [[ ]] long string keeps its -- text', 'a.lua', 's = [[\n-- not comment\n]]\n', 's = [[\n-- not comment\n]]\n'],
]

describe('stripComments keeps code and cuts only comments in R, Ruby, Nix, Perl and Lua', () => {
  for (const [label, file, input, expected] of cases) {
    it(label, () => {
      expect(stripComments(input, file)).toBe(expected)
    })
  }
})
