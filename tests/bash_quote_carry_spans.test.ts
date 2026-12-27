import { describe, expect, it } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

// `name:lineStart-lineEnd` of every symbol, through the real parseFile path.
async function rows(content: string): Promise<string[]> {
  const { symbols } = await parseFixture('run.sh', content)
  return symbols.map((s) => `${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('bash: a quote carried from the line above is applied before comments and heredocs are read', () => {
  // HAND-DERIVED: lines counted by hand; each file ends with a function that must still be found.
  it('H1: a message line ending in `#42"` closes its quote, the # is not a comment', async () => {
    const src = ['#!/bin/bash', 'release() {', '  git commit -m "chore: release', '', 'Closes #42"', '  git push', '}', '', 'deploy() {', '  echo hi', '}', ''].join('\n')
    const got = await rows(src)
    expect(got).toContain('release:2-7')
    expect(got).toContain('deploy:9-11')
  })

  it('H2: usage text whose last line ends `-h  help"; }` closes the function there', async () => {
    const src = ['#!/bin/bash', 'usage() { echo "Usage: foo', '  -h  help"; }', '', 'main() {', '  echo hi', '}', ''].join('\n')
    const got = await rows(src)
    expect(got).toContain('usage:2-3')
    expect(got).toContain('main:5-7')
  })

  it('H3: `<<` inside a multi-line python -c string opens no heredoc', async () => {
    const src = ['#!/bin/bash', 'calc() {', '  python -c "', 'n = 4', 'x = 1 << n', 'print(x)', '"', '}', '', 'after() {', '  echo hi', '}', ''].join('\n')
    const got = await rows(src)
    expect(got).toContain('calc:2-8')
    expect(got).toContain('after:10-12')
  })

  it('H6: a single-quoted backslash before a comment holding an apostrophe', async () => {
    const src = [
      '#!/usr/bin/env bash', // 1
      '', // 2
      'is_win() {', // 3
      "  if [[ \"$1\" == *'\\' ]]; then {", // 4
      '    echo win', // 5
      '  }; fi', // 6
      '}', // 7
      '', // 8
      'after_win() {', // 9
      '  echo after', // 10
      '}', // 11
      '', // 12
      "greet() { local IFS='\\'; echo hi; }", // 13
      '', // 14
      'mid() {', // 15
      '  echo mid', // 16
      '}', // 17
      '', // 18
      'clean() {', // 19
      "  echo \"$1\" | tr -d '\\' # drop { it's", // 20
      '}', // 21
      '', // 22
      'tail_fn() {', // 23
      '  echo tail', // 24
      '}', // 25
      '',
    ].join('\n')
    const got = await rows(src)
    expect(got).toContain('is_win:3-7')
    expect(got).toContain('after_win:9-11')
    expect(got).toContain('greet:13-13')
    expect(got).toContain('mid:15-17')
    expect(got).toContain('clean:19-21')
    expect(got).toContain('tail_fn:23-25')
  })

  // HAND-DERIVED: still-correct readings the reorder must keep.
  it('a real comment after a closed quote, a real heredoc and a quoted # stay as before', async () => {
    const src = [
      'a() {', // 1
      '  echo "x" # note { it',
      '  cat <<EOF', // 3
      'body } {', // 4
      'EOF', // 5
      '  echo "a#b"', // 6
      '}', // 7
      'b() {', // 8
      '  echo b', // 9
      '}', // 10
      '',
    ].join('\n')
    const got = await rows(src)
    expect(got).toContain('a:1-7')
    expect(got).toContain('b:8-10')
  })

  // HAND-DERIVED: 300 H1-shaped functions of six lines; the count of functions, not time, bounds the work.
  it('300 repeated multi-line messages yield exactly 300 spanned functions', async () => {
    const lines: string[] = []
    for (let i = 0; i < 300; i++) lines.push(`f${i}() {`, '  git commit -m "chore: release', '', 'Closes #42"', '  git push', '}')
    const got = await rows(lines.join('\n') + '\n')
    const fns = got.filter((r) => /^f\d+:/.test(r))
    expect(fns.length).toBe(300)
    expect(fns).toContain(`f299:${1 + 299 * 6}-${6 + 299 * 6}`)
  })
})
