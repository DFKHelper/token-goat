import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'
import {
  buildTranscriptOutline,
  formatCues,
  formatTimestamp,
  parseSliceOptions,
  parseTranscript,
  readTranscript,
  sliceTranscript,
} from '../src/transcript_extract.js'

const VTT = `WEBVTT

1
00:00:01.000 --> 00:00:05.000
<v Alice>Welcome everyone to the quarterly review.

2
00:00:05.500 --> 00:00:10.000
<v Bob>Thanks Alice. Let's start with revenue numbers.

3
00:05:00.000 --> 00:05:08.000
<v Alice>Revenue grew twenty percent year over year.
`

const SRT = `1
00:00:01,000 --> 00:00:04,000
Hello and welcome to the show.

2
00:00:04,500 --> 00:00:08,000
Today we discuss the widget launch.
`

describe('parseTranscript', () => {
  it('parses VTT cues with <v Name> speaker tags', () => {
    const cues = parseTranscript(VTT)
    expect(cues).toHaveLength(3)
    expect(cues[0]).toMatchObject({ speaker: 'Alice', text: 'Welcome everyone to the quarterly review.' })
    expect(cues[0]?.startSeconds).toBe(1)
    expect(cues[0]?.endSeconds).toBe(5)
    expect(cues[2]?.startSeconds).toBe(300)
  })

  it('reads a transcript file saved as UTF-16LE with a byte-order mark', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-transcript-utf16-'))
    try {
      const file = path.join(dir, 'talk.vtt')
      fs.writeFileSync(file, Buffer.from(`\uFEFF${VTT}`, 'utf16le'))
      expect(readTranscript(file)).toEqual(parseTranscript(VTT))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the speaker from a <v> tag carrying more than one class name', () => {
    // FORMAT-DERIVED: the W3C WebVTT spec's own voice-span example, https://www.w3.org/TR/webvtt1/#webvtt-cue-voice-span ("<v.first.loud Esme>It's a blue apple tree!" / "<v.second Mary>No way!").
    const content = `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n<v.first.loud Esme>It's a blue apple tree!\n\n00:00:02.000 --> 00:00:04.000\n<v.second Mary>No way!\n`
    const cues = parseTranscript(content)
    expect(cues).toHaveLength(2)
    expect(cues[0]).toMatchObject({ speaker: 'Esme', text: "It's a blue apple tree!" })
    expect(cues[1]).toMatchObject({ speaker: 'Mary', text: 'No way!' })
  })

  it('parses SRT cues with no speaker tag', () => {
    const cues = parseTranscript(SRT)
    expect(cues).toHaveLength(2)
    expect(cues[0]).toMatchObject({ speaker: null, text: 'Hello and welcome to the show.' })
    expect(cues[1]?.startSeconds).toBe(4.5)
  })

  it('recognizes a leading Name: prefix as a speaker when there is no <v> tag', () => {
    const content = `1\n00:00:01,000 --> 00:00:02,000\nAlice: hi there\n`
    const cues = parseTranscript(content)
    expect(cues[0]).toMatchObject({ speaker: 'Alice', text: 'hi there' })
  })

  it('returns an empty array for content with no cue timestamps', () => {
    expect(parseTranscript('not a transcript file')).toEqual([])
  })

  // #233 regression: the speaker was extracted from the <v Alice> tag on the raw first line, but the cue's text was then computed by running the leading-`Name:` heuristic a SECOND time on the tag-stripped text -- so dialogue that happens to start with "Word:" (e.g. "Bob said: hello") was mistaken for a redundant speaker label and silently deleted.
  it('does not strip a leading "Word:" from dialogue when the speaker already came from a <v> tag', () => {
    const content = `1\n00:00:01.000 --> 00:00:02.000\n<v Alice>Bob said: hello there everyone\n`
    const cues = parseTranscript(content)
    expect(cues[0]).toMatchObject({ speaker: 'Alice', text: 'Bob said: hello there everyone' })
  })

  it('still applies the leading Name: heuristic to text when there is no <v> tag on the cue (sibling of the #233 fix)', () => {
    const content = `1\n00:00:01,000 --> 00:00:02,000\nCarol: see you there\n`
    const cues = parseTranscript(content)
    expect(cues[0]).toMatchObject({ speaker: 'Carol', text: 'see you there' })
  })

  // FORMAT-DERIVED: W3C WebVTT, "WebVTT cue text span" (https://www.w3.org/TR/webvtt1/#webvtt-cue-text-span) defines exactly six escapes (`&amp;`, `&lt;`, `&gt;`, `&lrm;`, `&rlm;`, `&nbsp;`) and requires a literal `&` or `<` in cue text or a voice-span annotation to be written as one, so the escaped form is never the author's text. The parser stripped tags and shipped the escapes verbatim: a `--grep "Tom & Jerry"` slice then missed the cue and the outline listed the speaker as `Tom &amp; Jerry`.
  it('decodes the six WebVTT cue text escapes in cue text and in the <v> speaker annotation', () => {
    const content = `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Tom &amp; Jerry>Tom &amp; Jerry &lt;3 cats &gt; dogs\n\n00:00:03.000 --> 00:00:04.000\nan escaped &lt;i&gt; is text, not a tag\n`
    const cues = parseTranscript(content)
    expect(cues[0]).toMatchObject({ speaker: 'Tom & Jerry', text: 'Tom & Jerry <3 cats > dogs' })
    expect(cues[1]).toMatchObject({ speaker: null, text: 'an escaped <i> is text, not a tag' })
  })

  // HAND-DERIVED: SRT defines no escape syntax, so an `&amp;` in an SRT cue is the author's literal text and must survive byte-for-byte.
  it('leaves an ampersand escape in an SRT cue untouched', () => {
    const cues = parseTranscript(`1\n00:00:01,000 --> 00:00:04,000\nSRT keeps &amp; verbatim\n`)
    expect(cues[0]?.text).toBe('SRT keeps &amp; verbatim')
  })
})

describe('formatTimestamp', () => {
  it('formats seconds as HH:MM:SS', () => {
    expect(formatTimestamp(0)).toBe('00:00:00')
    expect(formatTimestamp(65)).toBe('00:01:05')
    expect(formatTimestamp(3661)).toBe('01:01:01')
  })
})

describe('buildTranscriptOutline', () => {
  it('lists unique speakers with cue counts and a duration', () => {
    const outline = buildTranscriptOutline(parseTranscript(VTT))
    expect(outline.speakers).toEqual(
      expect.arrayContaining([
        { name: 'Alice', cueCount: 2 },
        { name: 'Bob', cueCount: 1 },
      ]),
    )
    expect(outline.durationSeconds).toBe(308)
    expect(outline.markers).toEqual([
      { timestamp: '00:00:01', preview: 'Welcome everyone to the quarterly review.' },
      { timestamp: '00:05:00', preview: 'Revenue grew twenty percent year over year.' },
    ])
  })

  it('returns an empty outline for zero cues', () => {
    expect(buildTranscriptOutline([])).toEqual({ speakers: [], durationSeconds: 0, markers: [] })
  })

  // Regression: durationSeconds was taken from the last cue in ARRAY order, not the max endSeconds across all cues. Cues are not guaranteed to be chronologically ordered (multi-track exports, appended/corrected captions), so an out-of-order trailing cue silently corrupted the reported duration (and, via the bucket-size math it drove, could drop later cues from the markers list entirely).
  it('computes duration from the max end time across all cues, not the last cue in array order', () => {
    const outOfOrderVtt = `WEBVTT

1
00:00:10.000 --> 00:00:12.000
Line ten

2
00:00:20.000 --> 00:00:22.000
Line twenty

3
00:00:30.000 --> 00:00:32.000
Line thirty

4
00:00:01.000 --> 00:00:02.000
Line one appended last
`
    const outline = buildTranscriptOutline(parseTranscript(outOfOrderVtt))
    expect(outline.durationSeconds).toBe(32)
  })

  // Sibling regression to the durationSeconds fix: the marker-sampling loop also assumed cues arrive in non-decreasing startSeconds order to advance nextBucketStart, so an out-of-order array left every cue after the first permanently unreachable once a later cue happened to appear first.
  it('samples markers across the full duration even when cues are not in chronological array order', () => {
    const cues = [
      { index: 1, startSeconds: 100, endSeconds: 100, speaker: null, text: 'late cue appears first in array' },
      { index: 2, startSeconds: 0, endSeconds: 0, speaker: null, text: 'earliest cue appears second' },
      { index: 3, startSeconds: 10, endSeconds: 10, speaker: null, text: 'x' },
      { index: 4, startSeconds: 20, endSeconds: 20, speaker: null, text: 'x' },
    ]
    const outline = buildTranscriptOutline(cues, 10)
    expect(outline.markers.length).toBeGreaterThan(1)
    expect(outline.markers.map((m) => m.timestamp)).toContain('00:00:00')
  })

  // Regression: when every cue's endSeconds is 0 (zero-duration keyframe/scene-marker cues, e.g. `00:00:00.000 --> 00:00:00.000`), durationSeconds and therefore bucketSize both evaluate to 0, so nextBucketStart never advances past 0 and every cue satisfied the `startSeconds >= nextBucketStart` check -- turning the bounded "outline" into a full dump of every cue.
  it('caps the marker count even when all cues have zero duration (bucketSize would be 0)', () => {
    const cues = Array.from({ length: 50 }, (_, i) => ({
      index: i + 1,
      startSeconds: 0,
      endSeconds: 0,
      speaker: null,
      text: `cue ${i}`,
    }))
    const outline = buildTranscriptOutline(cues, 10)
    expect(outline.markers.length).toBeLessThanOrEqual(10)
  })

  // Regression: Math.max(...cues.map(...)) spreads every cue as an individual call argument, which throws "RangeError: Maximum call stack size exceeded" once the array is large enough (empirically >~120k elements on V8/Node) instead of computing the max -- a real crash on any long auto-generated word-level caption transcript, not just a theoretical concern.
  it('does not throw on a very large cue array (Math.max spread call-stack limit)', () => {
    const cues = Array.from({ length: 150000 }, (_, i) => ({
      index: i + 1,
      startSeconds: i,
      endSeconds: i + 1,
      speaker: null,
      text: `cue ${i}`,
    }))
    expect(() => buildTranscriptOutline(cues, 10)).not.toThrow()
    const outline = buildTranscriptOutline(cues, 10)
    expect(outline.durationSeconds).toBe(150000)
  })
})

describe('sliceTranscript', () => {
  const cues = parseTranscript(VTT)

  it('filters by speaker case-insensitively', () => {
    const sliced = sliceTranscript(cues, parseSliceOptions({ speaker: 'alice' }))
    expect(sliced).toHaveLength(2)
    expect(sliced.every((c) => c.speaker === 'Alice')).toBe(true)
  })

  it('filters by --from time range', () => {
    const sliced = sliceTranscript(cues, parseSliceOptions({ from: '00:01:00' }))
    expect(sliced).toHaveLength(1)
    expect(sliced[0]?.text).toContain('Revenue')
  })

  it('filters by --grep pattern', () => {
    const sliced = sliceTranscript(cues, parseSliceOptions({ grep: 'revenue' }))
    expect(sliced).toHaveLength(2)
  })

  it('combines multiple filters as AND', () => {
    const sliced = sliceTranscript(cues, parseSliceOptions({ speaker: 'Alice', grep: 'twenty' }))
    expect(sliced).toHaveLength(1)
  })

  it('rejects a --from spec with more than three colon-separated segments instead of silently truncating it', () => {
    expect(() => parseSliceOptions({ from: '1:02:03:04' })).toThrow('invalid time spec: 1:02:03:04')
  })
})

describe('formatCues', () => {
  it('renders timestamp, speaker, and text', () => {
    const cues = parseTranscript(VTT).slice(0, 1)
    expect(formatCues(cues)).toBe('[00:00:01] Alice: Welcome everyone to the quarterly review.')
  })

  it('omits the speaker segment when there is none', () => {
    const cues = parseTranscript(SRT).slice(0, 1)
    expect(formatCues(cues)).toBe('[00:00:01] Hello and welcome to the show.')
  })
})

// Provenance: HAND-DERIVED. A caption line of `<` with no `>` after it is what a damaged file or a stray angle bracket gives; the old tag pattern started a scan to the end of the line from every `<`, so 150,000 of them took about a minute and this size never finished on it. No clock: the row finishes, or the run does not. The reference below is that pattern, copied from before the change, and the fuzz row holds the new reader to its answers.
describe('a line of angle brackets costs time in proportion to its length', () => {
  const oldPlain = (line: string): string => line.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  const cue = (text: string): string => `WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n${text}\n`

  it('finishes on a long line of < with no >', () => {
    const line = '<'.repeat(150_000)
    expect(parseTranscript(cue(line))[0]?.text).toBe(line)
  })

  it('finishes on a long line of < in a file with word time tags', () => {
    const line = '<'.repeat(150_000)
    const cues = parseTranscript(`WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello <00:00:00.500>w\n${line}\n\n00:00:01.000 --> 00:00:02.000\nx\n`)
    expect(cues.map((c) => c.text)).toEqual([`hello w ${line}`, 'x'])
  })

  it('strips tags as the old pattern did', () => {
    const tokens = ['<', '>', '<>', 'a', ' ', '<b>', '</i>', '<<', '>>', 'x y', '<00:00:00.100>']
    let seed = 7
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    for (let k = 0; k < 600; k++) {
      let line = ''
      for (let t = next(10); t >= 0; t--) line += tokens[next(tokens.length)] as string
      const plain = parseTranscript(cue(`q${line}`))[0]?.text
      expect(plain, JSON.stringify(line)).toBe(oldPlain(`q${line}`))
      const timed = parseTranscript(`WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nz <00:00:00.500>w\nq${line}\n`)[0]?.text
      expect(timed, JSON.stringify(line)).toBe(oldPlain(`z <00:00:00.500>w q${line}`))
    }
  })
})
