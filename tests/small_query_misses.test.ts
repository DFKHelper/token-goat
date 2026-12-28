import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runXmlQuery } from '../src/read_structured_data.js'
import { validateReadOnlySelect } from '../src/sqlite_query.js'
import { parseTranscript } from '../src/transcript_extract.js'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('xml-query path that Git Bash turned into a Windows path', () => {
  // Provenance: HAND-DERIVED. MSYS2 path conversion rewrites an argument that starts with a slash to the Git install folder plus the rest (https://www.msys2.org/docs/filesystem-paths/#automatic-unix-windows-path-conversion).
  it('says to leave the first slash off and prints the command without it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-xmlq-'))
    dirs.push(dir)
    const file = join(dir, 'a.xml')
    writeFileSync(file, '<feed><entry>x</entry></feed>')
    const err: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      err.push(String(chunk))
      return true
    })
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    expect(runXmlQuery({ file, path: 'C:/Program Files/Git/feed/entry' })).toBe(1)
    const text = err.join('')
    expect(text).toContain('Leave the first slash off: token-goat xml-query')
    expect(text).toContain('xml-query')
    expect(text).toContain('feed/entry')
    expect(text).not.toContain('Program Files/Git/feed/entry\'')
    err.length = 0
    expect(runXmlQuery({ file, path: 'feed/missing' })).toBe(1)
    expect(err.join('')).not.toContain('Leave the first slash off')
  })
})

describe('sqlite-query and the word release', () => {
  it('lets a column alias be named release', () => {
    expect(() => validateReadOnlySelect('SELECT version AS release FROM t')).not.toThrow()
  })

  it('still refuses a statement that starts with release, and a second statement', () => {
    expect(() => validateReadOnlySelect('RELEASE sp1')).toThrow(/only SELECT statements are allowed/)
    expect(() => validateReadOnlySelect('SELECT 1; RELEASE sp1')).toThrow(/multiple statements/)
  })
})

describe('transcript cues', () => {
  // Provenance: FORMAT-DERIVED from the layout of YouTube automatic captions in WebVTT (https://www.w3.org/TR/webvtt1/#webvtt-cue-text-parsing-rules for the inline time tags): each cue repeats the line before it and adds one with word time tags.
  const AUTO = `WEBVTT
Kind: captions
Language: en

00:00:00.160 --> 00:00:02.230 align:start position:0%
hello<00:00:00.640><c> everyone</c>

00:00:02.230 --> 00:00:02.240 align:start position:0%
hello everyone


00:00:02.240 --> 00:00:04.000 align:start position:0%
hello everyone
welcome<00:00:02.800><c> back</c>

00:00:04.000 --> 00:00:04.010 align:start position:0%
welcome back


00:00:04.010 --> 00:00:06.000 align:start position:0%
welcome back
hello<00:00:04.500><c> everyone</c>
`

  it('drops the line an automatic caption carries over from the cue before', () => {
    expect(parseTranscript(AUTO).map((c) => c.text)).toEqual(['hello everyone', 'welcome back', 'hello everyone'])
  })

  it('keeps a repeated line when the file has no word time tags', () => {
    const plain = `WEBVTT

00:00:01.000 --> 00:00:02.000
Yes

00:00:02.000 --> 00:00:03.000
Yes
`
    expect(parseTranscript(plain).map((c) => c.text)).toEqual(['Yes', 'Yes'])
  })

  it('starts a new cue at a time line with no blank line in front of it', () => {
    const run = `WEBVTT

00:00:01.000 --> 00:00:02.000
first
00:00:02.000 --> 00:00:03.000
second
`
    expect(parseTranscript(run).map((c) => c.text)).toEqual(['first', 'second'])
  })
})
