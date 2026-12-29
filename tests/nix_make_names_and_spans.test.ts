// Provenance: FORMAT-DERIVED for Nix (identifier syntax `[a-zA-Z_][a-zA-Z0-9_'-]*` and the `''` string delimiter: Nix Reference Manual, "Syntax" https://nix.dev/manual/nix/latest/language/syntax and "String literals"); FORMAT-DERIVED for make (substitution references `$(var:a=b)` and function calls `$(info ...)`: GNU make manual, "Substitution References" and "Functions for Transforming Text"). Samples are small originals; expected rows are read off the source text.
import { describe, expect, it } from 'vitest'
import { extractNix } from '../src/languages/nix.js'
import { extractMakefile } from '../src/languages/makefile_idx.js'
import { parseSymbolsAsIndexed } from '../src/parser.js'

const nix = (src: string): string[] => extractNix(src, 'a.nix').map((s) => `${s.name} ${s.lineStart}-${s.lineEnd}`)
const nixNames = (src: string): string[] => nix(src).map((x) => x.split(' ')[0]!)
const make = (src: string): string[] => extractMakefile(src, 'Makefile').filter((s) => s.kind === 'makefile_target').map((s) => s.name)

describe('nix names ending in two single quotes', () => {
  it('reads a name ending in two quotes and the bindings after it', () => {
    expect(nixNames("{\n  foo'' = 1;\n  bar = 2;\n  baz = 3;\n}\n")).toEqual(["foo''", 'bar', 'baz'])
  })
  it('reads a let name ending in two quotes', () => {
    expect(nixNames("let\n  x'' = 1;\n  y = 2;\nin x'' + y\n")).toEqual(["x''", 'y'])
  })
  it('an indented string is still a string, also right after a space or an equals sign', () => {
    const src = "{\n  a = ''\n    b = 9;\n  '';\n  c = f ''\n    d = 8;\n  '';\n  e = 1;\n}\n"
    expect(nixNames(src)).toEqual(['a', 'c', 'e'])
  })
  it('an indented string after a number or a closing bracket is still a string', () => {
    const src = "{\n  a = (1) ''\n    b = 9;\n  '';\n  c = 1;\n}\n"
    expect(nixNames(src)).toEqual(['a', 'c'])
  })
})

describe('a nix binding spans up to its closing semicolon', () => {
  it('gives an attribute set, a list, a with and a let their whole span', () => {
    const src = [
      '{',
      '  config = {',
      '    inner = 1;',
      '    list = [',
      '      "a"',
      '      "b"',
      '    ];',
      '  };',
      '  pkgs = with import <nixpkgs> {}; [',
      '    hello',
      '  ];',
      '  v = let',
      '    t = 1;',
      '  in t;',
      '  last = 1;',
      '}',
      '',
    ].join('\n')
    expect(nix(src)).toEqual(['config 2-8', 'inner 3-3', 'list 4-7', 'pkgs 9-11', 'v 12-14', 't 13-13', 'last 15-15'])
  })
  it('a one-line binding and a binding with no semicolon keep their one line', () => {
    expect(nix('{\n  a = 1;\n  b = 2\n}\n')).toEqual(['a 2-2', 'b 3-3'])
  })
  it('a semicolon inside a string or comment does not end a binding', () => {
    const src = "{\n  a = \"x;\" + ''\n    y;\n  ''; # z;\n  b = 1;\n}\n"
    expect(nix(src)).toEqual(['a 2-4', 'b 5-5'])
  })
  it('reaches the span through the indexing entry point', () => {
    const got = parseSymbolsAsIndexed('{\n  a = {\n    b = 1;\n  };\n  c = 2;\n}\n', 'a.nix', 'nix')
    expect(got.filter((s) => s.name === 'a').map((s) => `${s.lineStart}-${s.lineEnd}`)).toEqual(['2-4'])
  })
})

describe('make rules with substitution references', () => {
  it('lists a rule whose prerequisites hold a substitution reference', () => {
    expect(make('prog: $(OBJS:.o=.c)\n\tcc -o $@ $^\nother: dep\n\ttrue\n')).toEqual(['prog', 'other'])
  })
  it('lists a rule whose prerequisite reference has an empty search pattern or a target with a replacement', () => {
    expect(make('a: $(X:=.o)\n\ttrue\n$(Y:.c=.o): c\n\ttrue\n')).toEqual(['a', '$(Y:.c=.o)'])
  })
  it('lists a rule whose target holds a variable and a pattern', () => {
    expect(make('$(BIN)/tool: main.o\n\ttrue\n${DIR}/x: y\n\ttrue\n')).toEqual(['$(BIN)/tool', '${DIR}/x'])
  })
  it('lists nothing for a top-level function call that holds a colon', () => {
    expect(make('$(info building a:b)\n$(warning x: y)\nreal: dep\n\ttrue\n')).toEqual(['real'])
  })
  it('an assignment whose value holds a colon or a reference is still not a rule', () => {
    expect(make('A := $(B:.c=.o)\nC = d:e\nrule: x\n\ttrue\n')).toEqual(['rule'])
  })
  it('an unbalanced reference masks nothing and the rule is still read', () => {
    expect(make('bad: $(oops\n\ttrue\nnext: x\n\ttrue\n')).toEqual(['bad', 'next'])
  })
})
