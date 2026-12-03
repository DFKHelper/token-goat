/** decideOutcome gives each pid exactly one outcome, and the outcome groups cover the input set. Provenance: HAND-DERIVED. Every tuple below is read off the rule "a signalled pid that is gone is retired unless a later reading proved another program; an unsignalled pid is never retired" independently of the implementation, and the exited-root tuples follow the same rule for a child killed or skipped after a re-read. */
import { describe, expect, it } from 'vitest'

import { decideOutcome, type Identity, type KillFacts, type KillOutcome } from '../src/kill_verdict.js'
import { killChildrenOfExitedRootOutcomes, type ExitedRootDeps } from '../src/process_tree.js'

const IDENTITIES: readonly Identity[] = ['ours', 'reused', 'exited', 'unknown']

function facts(signalled: boolean, deadlinePassed: boolean, latest: Identity, aliveAfter: boolean): KillFacts {
  return { signalled, deadlinePassed, latest, aliveAfter }
}

describe('decideOutcome', () => {
  const rows: readonly (readonly [string, KillFacts, KillOutcome])[] = [
    ['signalled and gone is retired', facts(true, false, 'ours', false), 'retired'],
    ['signalled, then found exited and gone is retired', facts(true, false, 'exited', false), 'retired'],
    ['signalled, then found reused and gone is notOurs, never retired', facts(true, false, 'reused', false), 'notOurs'],
    ['signalled, then unknown but gone is retired', facts(true, false, 'unknown', false), 'retired'],
    ['signalled and still alive is a survivor', facts(true, false, 'ours', true), 'survivor'],
    ['signalled, found exited yet alive is a survivor', facts(true, false, 'exited', true), 'survivor'],
    ['signalled, then proven another program and alive is notOurs', facts(true, false, 'reused', true), 'notOurs'],
    ['signalled, then unprovable and alive is unconfirmed', facts(true, false, 'unknown', true), 'unconfirmed'],
    ['unsignalled past the deadline is notTried', facts(false, true, 'ours', true), 'notTried'],
    ['past the deadline wins over a later reading', facts(false, true, 'exited', false), 'notTried'],
    ['unsignalled and unknown is unconfirmed', facts(false, false, 'unknown', true), 'unconfirmed'],
    ['unsignalled and reused is notOurs', facts(false, false, 'reused', true), 'notOurs'],
    ['unsignalled and exited is skippedGone', facts(false, false, 'exited', false), 'skippedGone'],
    ['unsignalled yet ours fails to notTried, never retired', facts(false, false, 'ours', true), 'notTried'],
  ]

  it.each(rows)('%s', (_name, input, expected) => {
    expect(decideOutcome(input)).toBe(expected)
  })

  it('never retires an unsignalled pid, whatever the other facts', () => {
    for (const deadlinePassed of [false, true]) {
      for (const latest of IDENTITIES) {
        for (const aliveAfter of [false, true]) {
          expect(decideOutcome(facts(false, deadlinePassed, latest, aliveAfter)), `unsignalled ${latest} deadline=${String(deadlinePassed)} alive=${String(aliveAfter)}`).not.toBe('retired')
        }
      }
    }
  })

  it('puts every pid of a mixed set in exactly one outcome group and covers the set', () => {
    const input = new Map<number, KillFacts>(rows.map(([, f], i) => [100 + i, f]))
    const groups = new Map<KillOutcome, number[]>()
    for (const [pid, f] of input) {
      const outcome = decideOutcome(f)
      groups.set(outcome, [...(groups.get(outcome) ?? []), pid])
    }
    const flat = [...groups.values()].flat()
    expect(new Set(flat).size, 'a pid landed in two outcome groups').toBe(flat.length)
    expect([...flat].sort((a, b) => a - b), 'the groups do not cover the input pids').toEqual([...input.keys()])
  })
})

describe('killChildrenOfExitedRootOutcomes', () => {
  // HAND-DERIVED: root 10, window [0, 100]; rows are [pid, ppid, created]. The rows are a snapshot, so every child is re-read before its signal.
  const ROWS = [[11, 10, 5], [12, 10, 6], [13, 10, 7], [14, 10, 8]]
  const answers: Record<number, 'same' | 'exited' | 'reused' | 'unreadable'> = { 12: 'exited', 13: 'reused', 14: 'unreadable' }

  it('records one outcome per child pid and keeps the public result shape', () => {
    const killed: number[] = []
    const deps: ExitedRootDeps = { rows: () => ROWS, recheck: (pid) => answers[pid] ?? 'same', kill: (pid) => { killed.push(pid); return { ok: true } } }

    const { result, outcomes } = killChildrenOfExitedRootOutcomes(10, 0, 100, deps)

    expect(killed, 'only the first child is signalled; every child is re-read first').toEqual([11])
    expect([...outcomes]).toEqual([[11, 'retired'], [12, 'skippedGone'], [13, 'notOurs'], [14, 'unconfirmed']])
    expect(result.ok, 'an unreadable re-read must not report a clean end').toBe(false)
    expect([...outcomes.keys()].sort(), 'every child in the window has an outcome').toEqual([11, 12, 13, 14])
  })

  // HAND-DERIVED: the first row is stale (its pid was reused after the table was read), so it must not be signalled.
  it('re-reads the first child before signalling it, as it does the later ones', () => {
    const killed: number[] = []
    const deps: ExitedRootDeps = { rows: () => [[11, 10, 5]], recheck: () => 'reused', kill: (pid) => { killed.push(pid); return { ok: true } } }

    const { outcomes } = killChildrenOfExitedRootOutcomes(10, 0, 100, deps)

    expect(killed, 'a reused pid is never signalled, even as the first child').toEqual([])
    expect(outcomes.get(11)).toBe('notOurs')
  })

  it('reports a child whose kill failed as a survivor', () => {
    const deps: ExitedRootDeps = { rows: () => [[11, 10, 5]], recheck: () => 'same', kill: () => ({ ok: false, note: 'denied' }) }

    const { result, outcomes } = killChildrenOfExitedRootOutcomes(10, 0, 100, deps)

    expect(outcomes.get(11)).toBe('survivor')
    expect(result).toEqual({ ok: false, note: 'denied' })
  })

  it('records nothing and fails when the process list cannot be read', () => {
    const { result, outcomes } = killChildrenOfExitedRootOutcomes(10, 0, 100, { rows: () => null, recheck: () => 'same', kill: () => ({ ok: true }) })

    expect(result.ok).toBe(false)
    expect(outcomes.size).toBe(0)
  })

  // HAND-DERIVED: two children whose kills both fail; each failure note must reach the result.
  it('keeps the note of every failed kill, not only the last', () => {
    const deps: ExitedRootDeps = { rows: () => [[11, 10, 5], [12, 10, 6]], recheck: () => 'same', kill: (pid) => ({ ok: false, note: pid === 11 ? 'first denied' : 'second denied' }) }

    const { result } = killChildrenOfExitedRootOutcomes(10, 0, 100, deps)

    expect(result.ok).toBe(false)
    expect(result.note, 'the first failure is not lost to the second').toContain('first denied')
    expect(result.note, 'the second failure is reported too').toContain('second denied')
  })
})
