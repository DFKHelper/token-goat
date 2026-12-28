import { describe, expect, it } from 'vitest'
import { extractBash } from '../src/languages/bash_idx.js'

// Fixtures are HAND-DERIVED from the Bash Reference Manual (3.1.2.3 Double Quotes, 3.5.4 Command Substitution, 3.5.5 Arithmetic Expansion): a command substitution inside double quotes starts a fresh quoting context, so a quote inside it neither ends nor opens the outer double quote. The `version=` line of the first row follows the probe Q1.sh of the P16 report (a hand-made script, not a capture).

function functions(content: string, name = 'sub.sh'): Array<{ name: string; start: number; end: number }> {
  return extractBash(content, name)
    .filter((symbol) => symbol.kind === 'function')
    .map((symbol) => ({ name: symbol.name, start: symbol.lineStart, end: symbol.lineEnd }))
}

describe('Bash quotes inside a command substitution that stands in double quotes', () => {
  it('finds both functions after a double-quoted substitution that holds quoted double quotes', () => {
    const content = `#!/usr/bin/env bash
set -e

version="$(grep '"version"' package.json | cut -d '"' -f 4)"

build() {
  echo "building $version"
}

deploy() {
  echo "deploying"
}
`
    expect(functions(content).map((f) => f.name)).toEqual(['build', 'deploy'])
  })

  it('finds the function after a substitution nested in a substitution, both inside double quotes', () => {
    const content = `x="$(echo "a'b" "$(echo '"')")"
f() {
  echo one
}
`
    expect(functions(content)).toEqual([{ name: 'f', start: 2, end: 4 }])
  })

  it('finds the function after a backtick substitution inside double quotes that holds a double quote', () => {
    const content = `x="\`echo '"'\`"
f() {
  echo one
}
`
    expect(functions(content)).toEqual([{ name: 'f', start: 2, end: 4 }])
  })

  it('finds the function after an arithmetic expansion inside double quotes that holds a nested substitution', () => {
    const content = `x="$(( $(echo '"') + (1 * 2) ))"
f() {
  echo one
}
`
    expect(functions(content)).toEqual([{ name: 'f', start: 2, end: 4 }])
  })

  it('finds the function after a substitution that runs over several lines inside double quotes', () => {
    const content = `x="$(
  grep '"v"' file |
    cut -d '"' -f 4
)"
f() {
  echo one
}
`
    expect(functions(content)).toEqual([{ name: 'f', start: 5, end: 7 }])
  })

  it('keeps a brace inside the substitution quotes out of the function depth', () => {
    const content = `f() {
  x="$(awk '{ print "}" }' file)"
}
g() {
  echo later
}
`
    expect(functions(content).map((f) => f.name)).toEqual(['f', 'g'])
  })

  it('still reads a double quote that follows the closed substitution as the end of the outer quote', () => {
    const content = `x="$(echo a)" y="b'c"
f() {
  echo one
}
`
    expect(functions(content)).toEqual([{ name: 'f', start: 2, end: 4 }])
  })

  it('ends a subshell function body at its own closing paren when a single quote holds a paren on a later line', () => {
    const content = `report() (
  msg='first line
) second line'
  echo "$msg"
  echo done
)

build() {
  echo build
}
`
    expect(functions(content)).toEqual([
      { name: 'report', start: 1, end: 6 },
      { name: 'build', start: 8, end: 10 },
    ])
  })

  it('ends a subshell function body at its own closing paren when a double quote holds a paren on a later line', () => {
    const content = `report() (
  msg="first line
) second $(echo ")") line"
  echo done
)

build() {
  echo build
}
`
    expect(functions(content)).toEqual([
      { name: 'report', start: 1, end: 5 },
      { name: 'build', start: 7, end: 9 },
    ])
  })

  it('ends an if-bodied function at its fi when a quoted word on a later line holds the word fi', () => {
    const content = `chk() if true; then
  echo "
fi
"
fi

next() {
  echo next
}
`
    expect(functions(content)).toEqual([
      { name: 'chk', start: 1, end: 5 },
      { name: 'next', start: 7, end: 9 },
    ])
  })

  it('finishes on a very deep and a very long open substitution', () => {
    const depth = 20_000
    const deep = `x="${'$('.repeat(depth)}echo${')'.repeat(depth)}"\nf() {\n  :\n}\n`
    expect(functions(deep).map((f) => f.name)).toEqual(['f'])
    const rows = Array.from({ length: 5_000 }, (_, n) => `  line ${n} '"'`).join('\n')
    const long = `x="$(\n${rows}\n)"\ng() {\n  :\n}\n`
    expect(functions(long).map((f) => f.name)).toEqual(['g'])
  })
})
