import { describe, expect, it } from 'vitest'

import { buildRecallHint } from '../src/bash_extractors.js'
import { placeholderMessage } from '../src/write_guards.js'

// HAND-DERIVED: a lone UTF-16 half, in raw text or as the JSON escape of one (`\ud83d`) that JSON.stringify writes.
const LONE_HALF = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]|\\ud[89ab][0-9a-f]{2}/i
const EMOJI = '\u{1f600}'

// Each row puts an emoji across the cut its function makes: `lead` ASCII units, then the emoji, then more text past the cap.
const CUTS: Array<[string, (text: string) => string, number]> = [
  ['buildRecallHint (cut at 57)', (text) => buildRecallHint(text, 'id1'), 56],
  ['placeholderMessage (cut at 100)', (text) => placeholderMessage(text), 99],
]

describe('a printed cut never leaves half of an emoji', () => {
  it.each(CUTS)('%s', (_name, print, lead) => {
    const shown = print(`${'a'.repeat(lead)}${EMOJI}${'b'.repeat(60)}`)
    expect(shown).toContain('a'.repeat(lead - 1))
    expect(shown).toContain('...')
    expect(LONE_HALF.test(shown)).toBe(false)
  })

  it.each(CUTS)('%s keeps a whole emoji that ends exactly at the cap', (_name, print, lead) => {
    const shown = print(`${'a'.repeat(lead - 1)}${EMOJI}${'b'.repeat(60)}`)
    expect(shown).toContain(EMOJI)
    expect(LONE_HALF.test(shown)).toBe(false)
  })
})
