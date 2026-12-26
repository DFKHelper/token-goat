import { describe, expect, it } from 'vitest'

import type { Config } from '../src/config.js'
import { defaultConfig } from '../src/config_defaults.js'
import { redactSerializedJson } from '../src/secret_redact.js'

// PROVENANCE: HAND-DERIVED: every document is built in the test with JSON.stringify, and the secret is a synthetic value written here.
const SECRET = 'abc123def'

/** A config whose `redaction` getter counts its reads; each redaction pass reads it twice (custom patterns, then strict). */
function countingConfig(): { config: Config; passes: () => number } {
  const config = defaultConfig()
  const redaction = config.redaction
  let reads = 0
  Object.defineProperty(config, 'redaction', {
    enumerable: true,
    get: () => {
      reads++
      return redaction
    },
  })
  return { config, passes: () => reads }
}

/** A document of `members` members, each a JSON document that says the word password in a value and names no secret key. */
function embeddedMembers(members: number): string {
  const body: Record<string, string> = {}
  for (let i = 0; i < members; i++) body[`m${i}`] = JSON.stringify({ note: 'password rules say min 8' })
  return JSON.stringify(body)
}

/** A document whose password sits `depth` JSON documents deep, each level wrapping the one below as a string member. */
function nested(depth: number): string {
  let doc = JSON.stringify({ password: SECRET })
  for (let i = 0; i < depth; i++) doc = JSON.stringify({ wrap: doc })
  return doc
}

describe('redactSerializedJson cost', () => {
  it.each([10, 40])('scans a clean document with %i embedded documents in a fixed number of passes per member', (members) => {
    const { config, passes } = countingConfig()
    const doc = embeddedMembers(members)
    expect(redactSerializedJson(doc, config)).toEqual({ text: doc, count: 0 })
    // The outer document costs a whole pass and a joined pass (two reads each) plus the fast-exit read; each embedded document costs the same five.
    expect(passes()).toBe(5 + 5 * members)
  })
})

describe('redactSerializedJson nesting', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])('hides the secret nested %i JSON documents deep', (depth) => {
    const out = redactSerializedJson(nested(depth))
    expect(out.count).toBeGreaterThan(0)
    expect(out.text).not.toContain(SECRET)
  })
})
