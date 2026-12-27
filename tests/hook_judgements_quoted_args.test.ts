/** Hook judgements that must read a command the way the shell does: a quoted or glued request method is not a read, and a `read` with a second argument is a different question from the same file alone. Provenance: FORMAT-DERIVED from curl's man page (-X, --request take the method as the next word or glued to the short flag) and gh's `gh api --help` (-X, --method); HAND-DERIVED for the key comparisons. */
import { describe, expect, it } from 'vitest'

import { curlHasUnsafeFlags, extractTgSurgicalRead, isCurlGetCommand, isReadOnlyGhApi } from '../src/bash_extractors.js'

describe('curl with a quoted method', () => {
  it.each([
    "curl -X 'DELETE' https://example.com/items/1",
    'curl -X "POST" https://example.com/items',
    "curl -X'PUT' https://example.com/items/1",
    "curl --request 'PATCH' https://example.com/items/1",
    'curl --request="DELETE" https://example.com/items/1',
  ])('%s is not a read', (cmd) => {
    expect(curlHasUnsafeFlags(cmd)).toBe(true)
    expect(isCurlGetCommand(cmd)).toBe(false)
  })

  it.each([
    'curl -s https://example.com/data.json',
    'curl -sSL https://example.com/data.json',
    "curl -X 'GET' https://example.com/data.json",
    'curl --request GET https://example.com/data.json',
  ])('%s stays a read', (cmd) => {
    expect(curlHasUnsafeFlags(cmd)).toBe(false)
  })
})

describe('gh api with a glued or quoted method', () => {
  it.each([
    'gh api -XPOST repos/o/r/issues',
    "gh api -X'DELETE' repos/o/r/issues/1",
    'gh api -X "PATCH" repos/o/r/issues/1',
    "gh api --method 'PUT' repos/o/r/topics",
    'gh api --method="DELETE" repos/o/r/issues/1',
  ])('%s is not a read', (cmd) => {
    expect(isReadOnlyGhApi(cmd)).toBe(false)
  })

  it.each([
    'gh api repos/o/r',
    'gh api -X GET repos/o/r',
    'gh api -XGET repos/o/r',
    "gh api -X 'GET' repos/o/r",
    'gh api --method=GET repos/o/r',
  ])('%s stays a read', (cmd) => {
    expect(isReadOnlyGhApi(cmd)).toBe(true)
  })
})

describe('the key of a token-goat read holds every argument that changes the answer', () => {
  const key = (cmd: string): string | undefined => extractTgSurgicalRead(cmd, '/proj')?.spec

  it('gives another range of one file another key', () => {
    expect(key('token-goat read src/a.ts 1-10')).not.toBe(key('token-goat read src/a.ts 11-20'))
    expect(key('token-goat read "src/a.ts" "1-10"')).toBe(key('token-goat read src/a.ts 1-10'))
  })

  it('gives another symbol of one file another key, and the same symbol in either spelling one key', () => {
    expect(key('token-goat read src/a.ts alpha')).not.toBe(key('token-goat read src/a.ts beta'))
    expect(key('token-goat read src/a.ts alpha')).toBe(key('token-goat read src/a.ts::alpha'))
  })

  it('keeps the whole-file key apart from a ranged one, and ignores a flag', () => {
    expect(key('token-goat read src/a.ts')).not.toBe(key('token-goat read src/a.ts 1-10'))
    expect(key('token-goat read src/a.ts --json')).toBe(key('token-goat read src/a.ts'))
  })
})
