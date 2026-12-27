/** The large text and CSV refusals stay far smaller than the read they refuse, even when a line or a cell is huge, and show no line twice. */

import { describe, expect, it } from 'vitest'

import { handleCsv, handleTxt } from '../src/hints/file_type_handler.js'

// HAND-DERIVED: sizes computed from the inputs typed here (one 400,000-char line is past the txt threshold on its own); the bound is the refusal's own length, never a clock.
const LONG = 'x'.repeat(400_000)
const BOUND = 4_000

describe('handleTxt preview size', () => {
  it('clips the one long line of a one-line file and shows it once', () => {
    const msg = handleTxt('/proj/dump.txt', `${LONG}\n`).message
    expect(msg.length).toBeLessThan(BOUND)
    expect(msg).toContain('clipped')
    expect(msg.split('xxxxxxxxxx').length - 1).toBeLessThan(40)
  })

  it('clips a long line among short ones and prints each short line once', () => {
    const lines = ['alpha-1', 'beta-2', LONG, 'gamma-4', 'delta-5', 'epsilon-6']
    const msg = handleTxt('/proj/dump.txt', `${lines.join('\n')}\n`).message
    expect(msg.length).toBeLessThan(BOUND)
    for (const short of ['alpha-1', 'beta-2', 'gamma-4', 'delta-5', 'epsilon-6']) expect(msg.split(short).length - 1, short).toBe(1)
  })
})

describe('handleCsv preview size', () => {
  it('clips wide header and sample cells', () => {
    const wide = (tag: string): string => `${tag}${'y'.repeat(50_000)}`
    const csv = `${wide('h1')},${wide('h2')},${wide('h3')}\n${wide('a')},${wide('b')},${wide('c')}\n${wide('d')},${wide('e')},${wide('f')}\n`
    const msg = handleCsv('/proj/wide.csv', csv).message
    expect(msg.length).toBeLessThan(BOUND * 2)
    expect(msg).toContain('clipped')
  })
})
