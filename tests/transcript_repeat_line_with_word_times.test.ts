/** An automatic caption line equal to one of the cue before is dropped as carried over only when it has no word times of its own; a repeat that carries word times was spoken again. Provenance: FORMAT-DERIVED from the automatic-caption layout in tests/small_query_misses.test.ts (the carried copy is the plain line with no inline time tags, the newly spoken line has them; inline time tags per https://www.w3.org/TR/webvtt1/#webvtt-cue-text-parsing-rules). No captured caption file is listed in tests/fixtures/PROVENANCE.tsv, so the layout is not checked against a capture. */

import { describe, expect, it } from 'vitest'

import { parseTranscript } from '../src/transcript_extract.js'

const SPOKEN_TWICE = `WEBVTT
Kind: captions
Language: en

00:00:00.160 --> 00:00:02.230 align:start position:0%
oh<00:00:00.640><c> no</c>

00:00:02.230 --> 00:00:02.240 align:start position:0%
oh no


00:00:02.240 --> 00:00:04.000 align:start position:0%
oh no
oh<00:00:02.800><c> no</c>
`

describe('a repeated automatic caption line', () => {
  it('is kept when it carries its own word times', () => {
    expect(parseTranscript(SPOKEN_TWICE).map((c) => c.text)).toEqual(['oh no', 'oh no'])
  })

  it('is still dropped when it is the plain copy carried over from the cue before', () => {
    const carriedOnly = SPOKEN_TWICE.replace('oh<00:00:02.800><c> no</c>', 'next<00:00:02.800><c> line</c>')
    expect(parseTranscript(carriedOnly).map((c) => c.text)).toEqual(['oh no', 'next line'])
  })
})
