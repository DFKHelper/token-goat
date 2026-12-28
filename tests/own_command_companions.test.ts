// Provenance: HAND-DERIVED (command spellings written from the P27 report, independent of the matcher).
import { describe, expect, it } from 'vitest'
import { isTokenGoatOwnCommand } from '../src/hooks_bash_commands.js'

describe('isTokenGoatOwnCommand with plain companions', () => {
  it.each([
    'cd /tmp/proj && token-goat read src/a.ts',
    'date; token-goat map --compact',
    'echo start && token-goat symbol Foo && pwd',
    'FOO=1 && token-goat outline src/a.ts',
    'cd src && true && tg symbol Foo',
  ])('treats %s as our own', (cmd) => {
    expect(isTokenGoatOwnCommand(cmd)).toBe(true)
  })

  it.each([
    'npm test && token-goat read src/a.ts',
    'git log && token-goat symbol Foo',
    'cd /tmp && npm run build && token-goat symbol Foo',
    'echo hi > out.txt && token-goat symbol Foo',
    'echo $(npm test) && token-goat symbol Foo',
    'cd /tmp && npm test',
  ])('still compresses %s', (cmd) => {
    expect(isTokenGoatOwnCommand(cmd)).toBe(false)
  })

  it('keeps the first-segment rule', () => {
    expect(isTokenGoatOwnCommand('token-goat read src/a.ts | head -5')).toBe(true)
  })
})
