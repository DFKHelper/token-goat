import { describe, expect, it } from 'vitest'
import { extractBash } from '../src/languages/bash_idx.js'

// Provenance: the case-pattern rows are a CAPTURE of lines 1280-1318 of the git-completion.bash that Git for Windows ships (C:/Program Files/Git/mingw64/share/git/completion/git-completion.bash, function __git_aliased_command), cut to its case statement; the one-line `{)` arm is verbatim. Every other fixture is HAND-DERIVED from the Bash Reference Manual: 3.2.5.1 Command Grouping (a `{` opens a group only as a reserved word, followed by whitespace, where a command can start), 3.5.3 Shell Parameter Expansion (`${...}` is one unit, and `#` inside it is no comment), 3.5.1 Brace Expansion (`{a,b}` and `{1..3}` open no group), 3.1.2.1 Escape Character, 3.6.6 Here Documents.

function lines(...rows: string[]): string {
  return rows.join('\n') + '\n'
}

function functions(content: string): Array<{ name: string; start: number; end: number }> {
  return extractBash(content, 'braces.sh')
    .filter((symbol) => symbol.kind === 'function')
    .map((symbol) => ({ name: symbol.name, start: symbol.lineStart, end: symbol.lineEnd }))
}

describe('Bash braces that are text open no group', () => {
  it('finds the function after the case arm `{)` of git-completion.bash', () => {
    const content = lines(
      '__git_aliased_command ()',
      '{',
      '\tlocal cur=$1 last list= word cmdline',
      '',
      '\twhile [[ -n "$cur" ]]; do',
      '\t\tfor word in $cmdline; do',
      '\t\t\tcase "$word" in',
      '\t\t\t\\!gitk|gitk)',
      '\t\t\t\tcur="gitk"',
      '\t\t\t\tbreak',
      '\t\t\t\t;;',
      '\t\t\t\\!*)\t: shell command alias ;;',
      '\t\t\t-*)\t: option ;;',
      '\t\t\t\\(\\))   : skip parens of shell function definition ;;',
      '\t\t\t{)\t: skip start of shell helper function ;;',
      '\t\t\t:)\t: skip null command ;;',
      "\t\t\t\\'*)\t: skip opening quote after sh -c ;;",
      '\t\t\t*)',
      '\t\t\t\tcur="${word%;}"',
      '\t\t\t\tbreak',
      '\t\t\tesac',
      '\t\tdone',
      '\tdone',
      '',
      '\tcur=$last',
      '}',
      '',
      '__git_find_on_cmdline ()',
      '{',
      '\techo found',
      '}',
    )
    expect(functions(content)).toEqual([
      { name: '__git_aliased_command', start: 1, end: 26 },
      { name: '__git_find_on_cmdline', start: 28, end: 31 },
    ])
  })

  it('ends a function at its own closing brace past an escaped opening brace', () => {
    const content = lines('f() {', '  echo \\{ literal', '}', 'g() {', '  echo later', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 3 },
      { name: 'g', start: 4, end: 6 },
    ])
  })

  it('ends a function at its own closing brace despite an escaped closing brace', () => {
    const content = lines('f() {', '  echo \\} literal', '}', 'g() {', '  echo later', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 3 },
      { name: 'g', start: 4, end: 6 },
    ])
  })

  it('does not take the hash after a space inside a parameter expansion for a comment', () => {
    const content = lines('f() {', '  y=${x// #/_}', '  echo "$y"', '}', 'g() {', '  echo later', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 4 },
      { name: 'g', start: 5, end: 7 },
    ])
  })

  it('reads a parameter expansion that holds a brace as one unit', () => {
    const content = lines('f() {', '  y=${x//{/(}', '  z=${y:-${w}}', '}', 'g() {', '  echo later', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 4 },
      { name: 'g', start: 5, end: 7 },
    ])
  })

  it('does not count a lone brace word that is an argument, not a command', () => {
    const content = lines('f() {', '  echo { and more', '}', 'g() {', '  echo later', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 3 },
      { name: 'g', start: 4, end: 6 },
    ])
  })

  it('keeps brace expansion words as they were', () => {
    const content = lines('f() {', '  echo {a,b} {1..3} ${x}{c,d} pre{x,y}post', '  mkdir -p out/{bin,lib}', '}', 'g() {', '  echo later', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 4 },
      { name: 'g', start: 5, end: 7 },
    ])
  })

  it('keeps a here-document body with braces out of the count', () => {
    const content = lines('f() {', '  cat <<EOF', '{ not a group', 'EOF', '}', 'g() {', '  echo later', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 5 },
      { name: 'g', start: 6, end: 8 },
    ])
  })

  it('keeps one-line functions, groups and the other function spellings as they were', () => {
    const content = lines('a() { echo hi; }', 'function b { echo hi; }', 'c(){ echo hi; }', 'function d()', '{', '  { echo grouped; }', '}', 'e() {', '  echo later', '}')
    expect(functions(content)).toEqual([
      { name: 'a', start: 1, end: 1 },
      { name: 'b', start: 2, end: 2 },
      { name: 'c', start: 3, end: 3 },
      { name: 'd', start: 4, end: 7 },
      { name: 'e', start: 8, end: 10 },
    ])
  })
})

describe('Bash functions inside a group in braces at the top level', () => {
  it('finds the functions of a script wrapped in a group, with their spans', () => {
    const content = lines(
      '#!/usr/bin/env bash',
      '{ # this ensures the entire script is downloaded #',
      '',
      'install_it() {',
      '  echo one',
      '}',
      '',
      'do_install() {',
      '  install_it',
      '}',
      '',
      'do_install',
      '',
      '} # this ensures the entire script is downloaded #',
    )
    expect(functions(content)).toEqual([
      { name: 'install_it', start: 4, end: 6 },
      { name: 'do_install', start: 8, end: 10 },
    ])
  })

  it('finds a function inside a group that opens on its own line, and the function after it', () => {
    const content = lines('{', '  inner() {', '    echo in', '  }', '}', 'after() {', '  echo after', '}')
    expect(functions(content)).toEqual([
      { name: 'inner', start: 2, end: 4 },
      { name: 'after', start: 6, end: 8 },
    ])
  })

  it('still does not index a function defined inside another function', () => {
    const content = lines('outer() {', '  inner() {', '    echo in', '  }', '  inner', '}', 'after() {', '  echo after', '}')
    expect(functions(content)).toEqual([
      { name: 'outer', start: 1, end: 6 },
      { name: 'after', start: 7, end: 9 },
    ])
  })

  it('still does not index a function defined inside a group inside a function', () => {
    const content = lines('outer() {', '  {', '    inner() {', '      echo in', '    }', '  }', '}', 'after() {', '  echo after', '}')
    expect(functions(content).map((f) => f.name)).toEqual(['outer', 'after'])
  })
})

describe('Bash function that never closes', () => {
  it('ends it at a column-0 function header and goes on', () => {
    const content = lines('f() {', '  echo one', 'g() {', '  echo two', '}', 'h() {', '  echo three', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 2 },
      { name: 'g', start: 3, end: 5 },
      { name: 'h', start: 6, end: 8 },
    ])
  })

  it('ends it at a column-0 function header in the keyword spelling', () => {
    const content = lines('f() {', '  { echo open', '}', 'function g {', '  echo two', '}', 'function h()', '{', '  echo three', '}')
    expect(functions(content)).toEqual([
      { name: 'f', start: 1, end: 3 },
      { name: 'g', start: 4, end: 6 },
      { name: 'h', start: 7, end: 10 },
    ])
  })

  it('does not promote a column-0 function header inside a function that does close', () => {
    const content = lines('outer() {', 'inner() {', '  echo in', '}', '}', 'tail() {', '  echo tail', '}')
    expect(functions(content)).toEqual([
      { name: 'outer', start: 1, end: 5 },
      { name: 'tail', start: 6, end: 8 },
    ])
  })

  it('does not promote an indented function header', () => {
    const content = lines('f() {', '  echo one', '  g() {', '    echo two', '  }', '', 'h() {', '  echo three', '}')
    expect(functions(content).map((f) => f.name)).toEqual(['f', 'h'])
  })

  it('leaves a function that never closes and meets no further header as it was', () => {
    const content = lines('f() {', '  echo one', '  { echo open', 'echo tail')
    expect(functions(content)).toEqual([{ name: 'f', start: 1, end: 1 }])
  })

  it('finishes on a long file where every function slips', () => {
    const rows: string[] = []
    for (let n = 0; n < 3_000; n++) rows.push(`f${n}() {`, '  { :', '}')
    const names = functions(lines(...rows)).map((f) => f.name)
    expect(names.slice(0, 2)).toEqual(['f0', 'f1'])
    expect(new Set(names).size).toBe(names.length)
  })
})
