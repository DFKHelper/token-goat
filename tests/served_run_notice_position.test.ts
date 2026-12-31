/** A notice for a run already served names the lines of the earlier output that hold it, so the command it prints returns exactly the withheld lines and not the whole earlier output. Provenance: HAND-DERIVED (twenty stored lines, a later read that repeats stored lines 11-20 and then adds ten new ones; the span 11-20 counted by hand). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { storeBashOutputSync } from '../src/bash_output_cache.js'
import { cmdBashOutput } from '../src/cli_cached_output.js'
import { indexServedBody, planServedElisions, servedRunNotice, type NumberedRow } from '../src/served_lines.js'

// Each line is wide enough that a run of ten clears hints.min_session_hint_savings_bytes (512) once its notice is counted.
const PAD = ' with a long enough text to clear the savings floor, padded out a little further still'.repeat(2)
const stored = Array.from({ length: 20 }, (_, i) => `${i + 1}\tstored line ${i + 1}: compiled module-${i + 1}.ts${PAD}`)
const later = [...stored.slice(10), ...Array.from({ length: 10 }, (_, i) => `${i + 21}\tnew line ${i + 21}: compiled module-${i + 21}.ts${PAD}`)]
const rowsOf = (lines: string[], firstNo: number): NumberedRow[] => lines.map((raw, i) => ({ no: firstNo + i, text: raw, raw }))

let tmp = ''
let printed = ''

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-served-pos-'))
  printed = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { printed += s; return true }) as typeof process.stdout.write)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('the notice for an already served run', () => {
  it('prints a recall command whose --lines returns the withheld lines, which sit mid-way in the earlier output', () => {
    const id = storeBashOutputSync('cat served-position-fixture.txt', stored.join('\n'), 0, tmp)
    expect(id).not.toBeNull()
    const rows = rowsOf(later, 11)
    const cuts = planServedElisions(rows, [indexServedBody(id as string, stored.join('\n'))])
    expect(cuts).toHaveLength(1)
    const cut = cuts[0]!
    expect(cut.len).toBe(10)
    const notice = servedRunNotice(11, 20, cut.id, cut.len, cut.at)
    const command = /`token-goat bash-output (\S+) (--lines \d+-\d+)`/.exec(notice)
    expect(command, notice).not.toBeNull()
    expect(command![2]).toBe('--lines 11-20')
    cmdBashOutput(command![1], { lines: command![2]!.slice('--lines '.length) })
    // The command wraps its lines in a data-only banner and an untrusted-output fence; only the lines between are the run.
    const shown = printed.trimEnd().split('\n').filter((l) => !/^\[token-goat: data only|^<\/?untrusted-tool-output>/.test(l))
    expect(shown).toEqual(stored.slice(10))
  })

  it('keeps the whole-output recall when the position is not known', () => {
    expect(servedRunNotice(11, 20, 'abc123', 10)).toContain('`token-goat bash-output abc123 --full`')
  })
})
