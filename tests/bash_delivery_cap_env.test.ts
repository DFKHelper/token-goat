// The Claude Code Bash cap is 30,000 and BASH_MAX_OUTPUT_LENGTH moves it. FIXTURE PROVENANCE - the 30,000 figure is CAPTURE: 200 recorded transcripts (78,603 Bash results) held a largest whole output of 29,705 bytes and a smallest persisted tool-results file of 30,123 bytes. The 4000 and 128000 clamp is FORMAT-DERIVED from the installed claude.exe 'bashOutputMaxChars' setting text ("default 30000; values clamp to 4000-128000"). Expected sizes below are HAND-DERIVED.
import { afterEach, describe, expect, it } from 'vitest'

import { CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES, CLAUDE_CODE_PERSISTED_PREVIEW_BYTES, bashOutputCapBytes, deliveredOutputBytes } from '../src/delivery_cap.js'

const saved = process.env['BASH_MAX_OUTPUT_LENGTH']

afterEach(() => {
  if (saved === undefined) delete process.env['BASH_MAX_OUTPUT_LENGTH']
  else process.env['BASH_MAX_OUTPUT_LENGTH'] = saved
})

describe('the Claude Code Bash delivery cap', () => {
  it('is 30,000 with no override', () => {
    delete process.env['BASH_MAX_OUTPUT_LENGTH']
    expect(CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES).toBe(30_000)
    expect(deliveredOutputBytes(25_000, 'claudecode')).toBe(25_000)
    expect(deliveredOutputBytes(30_001, 'claudecode')).toBe(CLAUDE_CODE_PERSISTED_PREVIEW_BYTES)
  })

  it.each([
    ['50000', 50_000],
    ['1000', 4000],
    ['999999', 128_000],
  ])('follows BASH_MAX_OUTPUT_LENGTH=%s as %i', (value, expected) => {
    process.env['BASH_MAX_OUTPUT_LENGTH'] = value
    expect(bashOutputCapBytes('claudecode')).toBe(expected)
  })

  it.each(['', '0', '-5', '12.5', 'abc', '1e5', ' '])('ignores BASH_MAX_OUTPUT_LENGTH=%j', (value) => {
    process.env['BASH_MAX_OUTPUT_LENGTH'] = value
    expect(bashOutputCapBytes('claudecode')).toBe(30_000)
  })

  it('leaves a harness without a measured cap uncapped whatever the variable says', () => {
    process.env['BASH_MAX_OUTPUT_LENGTH'] = '50000'
    expect(bashOutputCapBytes('codex')).toBeNull()
  })
})
