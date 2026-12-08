import { describe, expect, it } from 'vitest'

import { buildReminder } from '../src/session_reminder.js'

describe('buildReminder prompt-cache stability', () => {
  it.each([true, false])('returns identical text on repeated calls (indexed=%s)', (indexed) => {
    const first = buildReminder(indexed)
    expect(buildReminder(indexed)).toBe(first)
    expect(buildReminder(indexed)).toBe(first)
  })

  it('returns the same indexed text after a generic call in between', () => {
    const indexedFirst = buildReminder(true)
    buildReminder(false)
    expect(buildReminder(true)).toBe(indexedFirst)
  })
})
