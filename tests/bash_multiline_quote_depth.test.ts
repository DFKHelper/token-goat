import { describe, expect, it } from 'vitest'
import { extractBash } from '../src/languages/bash_idx.js'

// Fixtures are HAND-DERIVED from shell quoting rules: a single-quoted word runs across newlines until its closing quote, so a brace inside it is text, not a block.

describe('Bash braces inside a multi-line quoted word do not change function nesting', () => {
  it('finds the function after an awk program whose closing brace sits on a later line', () => {
    const content = `f() {
  awk '{
    print $1
  }' file
}
g() {
  echo later
}
`
    const names = extractBash(content, 'awk.sh').map((symbol) => symbol.name)
    expect(names).toContain('f')
    expect(names).toContain('g')
  })

  it('finds the function after a sed script whose closing brace sits on a later line', () => {
    const content = `f() {
  sed 's/a/b/
  }' file
}
g() {
  echo later
}
`
    const names = extractBash(content, 'sed.sh').map((symbol) => symbol.name)
    expect(names).toContain('g')
  })

  it('finds the function after an escaped quote outside quotes, which opens no word', () => {
    const content = `f() {
  echo \\'
}
g() {
  echo later
}
`
    const names = extractBash(content, 'escape.sh').map((symbol) => symbol.name)
    expect(names).toContain('g')
  })

  it('finds the function after a single-line awk program that holds balanced braces', () => {
    const content = `f() {
  awk '{ print $1 }' file
}
g() {
  echo later
}
`
    const names = extractBash(content, 'single.sh').map((symbol) => symbol.name)
    expect(names).toContain('g')
  })

  it('finds the function after an ANSI-C word whose escaped quote stays inside it', () => {
    const content = `f() {
  echo $'it\\'s'
}
g() {
  echo later
}
`
    const names = extractBash(content, 'ansi.sh').map((symbol) => symbol.name)
    expect(names).toContain('f')
    expect(names).toContain('g')
  })
})
