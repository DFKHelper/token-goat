// Provenance: HAND-DERIVED from ps(1)'s -o column order (pid, ppid, lstart as a 24-character date, args) for the one positive row; the other rows use text no ps run prints, with the expected answer worked out by hand from the spec in processListFromPsOutput's comment.
import { describe, expect, it } from 'vitest'

import { processListFromPsOutput } from '../src/cli_doctor_process.js'

describe('processListFromPsOutput reports ps output it cannot read as unreadable, not as an empty table', () => {
  it('reads a row in the pid, ppid, lstart, args layout into a process', () => {
    const rows = processListFromPsOutput('  4321     1 Wed Dec  2 22:55:54 2026 node /x/token-goat.mjs --worker-daemon\n')
    expect(rows).toEqual([expect.objectContaining({ processId: 4321, parentProcessId: 1, commandLine: 'node /x/token-goat.mjs --worker-daemon' })])
  })

  // Provenance: FORMAT-DERIVED from Apple adv_cmds ps/keyword.c, which gives lstart a left-justified 28-column width; macOS CI printed 515 unparsed lines
  it('reads a macOS row whose lstart column is padded past 24 characters', () => {
    const rows = processListFromPsOutput('  4321     1 Wed Dec  2 22:55:54 2026     node /x/token-goat.mjs --worker-daemon\n')
    expect(rows).toEqual([expect.objectContaining({ processId: 4321, parentProcessId: 1, commandLine: 'node /x/token-goat.mjs --worker-daemon', startTime: 'Wed Dec  2 22:55:54 2026' })])
  })

  it('answers unreadable, naming the line count, when output has text and no row parses', () => {
    expect(processListFromPsOutput('ps: unexpected layout\nsecond line\n')).toEqual({ reason: 'ps printed 2 lines and none parsed as a process row' })
  })

  it('answers an empty table for empty output, which is a real empty machine', () => {
    expect(processListFromPsOutput('')).toEqual([])
  })

  it('keeps the rows that parse when other lines do not', () => {
    const rows = processListFromPsOutput('garbage line\n  4321     1 Wed Dec  2 22:55:54 2026 node x.mjs\n')
    expect(rows).toEqual([expect.objectContaining({ processId: 4321 })])
  })
})
