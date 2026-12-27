/** Transcript slicing refuses a time value with a unit, and a speaker name may hold any letter. */
import { describe, expect, it } from 'vitest'

import { parseSliceOptions, parseTranscript } from '../src/transcript_extract.js'

// PROVENANCE: HAND-DERIVED. The time values and speaker names are written here from the documented HH:MM:SS form and ordinary accented names; no producer output is involved.
describe('--from and --to take clock digits only', () => {
  it('refuses a value with a unit instead of reading it as seconds, and shows the accepted form', () => {
    for (const bad of ['10m', '1h30', '5s', '1.5', '-3', '1:2x']) {
      expect(() => parseSliceOptions({ from: bad }), bad).toThrow(/invalid time spec: .*HH:MM:SS/)
    }
  })

  it('still reads SS, MM:SS and HH:MM:SS', () => {
    expect(parseSliceOptions({ from: '90' }).fromSeconds).toBe(90)
    expect(parseSliceOptions({ from: '01:30' }).fromSeconds).toBe(90)
    expect(parseSliceOptions({ to: '1:01:30' }).toSeconds).toBe(3690)
  })
})

describe('speaker names with letters outside A to Z', () => {
  it('reads an accented name before the colon as the speaker', () => {
    const cues = parseTranscript('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nJosé Núñez: hola a todos\n')
    expect(cues[0]?.speaker).toBe('José Núñez')
    expect(cues[0]?.text).toBe('hola a todos')
  })

  it('reads a name that starts with a non-ASCII letter', () => {
    const cues = parseTranscript('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nÉlodie: bonjour\n')
    expect(cues[0]?.speaker).toBe('Élodie')
  })
})
