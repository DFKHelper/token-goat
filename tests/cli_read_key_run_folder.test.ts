/** A surgical-read key names the folder the command ran in when it names no file, so the same command in two folders is no repeat. */
// Provenance: HAND-DERIVED. The key is a plain string built from the command; no external producer.
import { describe, expect, it } from 'vitest'

import { cliReadKey } from '../src/bash_extractors.js'

describe('cliReadKey run folder', () => {
  it('differs between two folders for a command that names no file', () => {
    expect(cliReadKey('symbol', 'foo', 'token-goat symbol foo', null, '/a')).not.toBe(cliReadKey('symbol', 'foo', 'token-goat symbol foo', null, '/b'))
  })

  it('is the same for the same command in one folder', () => {
    expect(cliReadKey('symbol', 'foo', 'token-goat symbol foo', null, '/a')).toBe(cliReadKey('symbol', 'foo', 'token-goat symbol foo', null, '/a'))
  })

  it('ignores the folder when the command names a file', () => {
    expect(cliReadKey('read', '/p/x.ts::foo', 'token-goat read /p/x.ts::foo', '/p/x.ts', '/a')).toBe(cliReadKey('read', '/p/x.ts::foo', 'token-goat read /p/x.ts::foo', '/p/x.ts', '/b'))
  })

  it('keeps the old key with no folder given', () => {
    expect(cliReadKey('symbol', 'foo', 'token-goat symbol foo')).toBe('symbol::foo')
  })
})
