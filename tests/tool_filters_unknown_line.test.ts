// Every registered filter must keep a line it cannot know, or count it in a note, on a failed run (w197 case 7).

import { describe, expect, it } from 'vitest'

import { TOOL_FILTERS } from '../src/tool_filters/dispatch.js'
import type { ToolFilter } from '../src/tool_filters/index.js'

// PROVENANCE HAND-DERIVED: the output is built here from filler rows plus one made-up sentence no filter has a rule for, so the expectation does not come from any filter's own matcher.
const UNKNOWN = 'zqx-unknown-7731 the frobnicator rejected widget 42'

/** Filters that still fold the unknown line without counting it. The list may only shrink: a listed filter that passes fails the test, so the entry must be removed. */
const NOT_YET_COVERED: Record<string, string> = {
  maven: 'a failed mvn run drops a plain log line that no rule names, with no counting note (not yet fixed)',
}

function argvFor(f: ToolFilter): string[] {
  const bin = [...f.binaries][0] ?? f.name
  const sub = [...f.subcommands][0]
  return sub ? [bin, sub] : [bin]
}

function outputFor(): string {
  const rows: string[] = []
  for (let i = 0; i < 300; i++) rows.push(`step ${i} finished without incident in module m${i % 7}`)
  rows.splice(150, 0, UNKNOWN)
  return rows.join('\n') + '\n'
}

function keepsOrCounts(f: ToolFilter): boolean {
  const out = f.apply(outputFor(), '', 1, argvFor(f)).text
  if (out.includes(UNKNOWN)) return true
  return /\[[^\]\n]*\d[^\]\n]*\]/.test(out)
}

describe('every filter keeps an unknown line on a failed run', () => {
  for (const f of TOOL_FILTERS) {
    if (f.name in NOT_YET_COVERED) continue
    it(`${f.name} keeps the line or counts it`, () => {
      expect(keepsOrCounts(f), `${f.name} dropped the unknown line without a counting note`).toBe(true)
    })
  }

  it('every NOT_YET_COVERED entry names a registered filter that still fails', () => {
    const byName = new Map(TOOL_FILTERS.map((f) => [f.name, f]))
    for (const name of Object.keys(NOT_YET_COVERED)) {
      const f = byName.get(name)
      expect(f, `${name} is not registered`).toBeDefined()
      expect(keepsOrCounts(f!), `${name} now passes: remove it from NOT_YET_COVERED`).toBe(false)
    }
  })
})
