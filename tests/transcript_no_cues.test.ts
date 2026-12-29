/** `transcript` on a file with no cues at all says so, with the words transcript-outline uses, and exits 1; a real transcript whose filter finds nothing keeps "no cues match" and exit 0. Provenance: HAND-DERIVED (WebVTT cue grammar: a WEBVTT header, a blank line, then `start --> end` timing lines with text). */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { cmdTranscript, cmdTranscriptOutline } from '../src/cli_office.js'

let dir: string
const savedExit = process.exitCode

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-transcript-'))
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'just some notes\nwith no timing lines at all\n')
  fs.writeFileSync(path.join(dir, 'talk.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nAlice: hello there\n\n00:00:04.000 --> 00:00:06.000\nBob: goodbye now\n')
})

afterEach(() => {
  process.exitCode = savedExit
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function capture(fn: () => void): string {
  let stdout = ''
  const origOut = process.stdout.write.bind(process.stdout)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => {
    stdout += s
    return true
  }
  try {
    fn()
  } finally {
    process.stdout.write = origOut
  }
  return stdout
}

describe('transcript on a file with no cues', () => {
  it('gives the outline message and exit 1 for a file that is no transcript', () => {
    process.exitCode = 0
    const outline = capture(() => cmdTranscriptOutline(path.join(dir, 'notes.txt'), {}))
    process.exitCode = 0
    const text = capture(() => cmdTranscript(path.join(dir, 'notes.txt'), {}))
    expect(text).toBe(outline)
    expect(text).toContain('no cues found')
    expect(process.exitCode).toBe(1)
  })

  it('keeps "no cues match" and exit 0 for a real transcript whose filter finds nothing', () => {
    process.exitCode = 0
    const text = capture(() => cmdTranscript(path.join(dir, 'talk.vtt'), { grep: 'zebra' }))
    expect(text).toContain('no cues match')
    expect(process.exitCode ?? 0).toBe(0)
  })

  it('still prints the cues of a real transcript', () => {
    process.exitCode = 0
    const text = capture(() => cmdTranscript(path.join(dir, 'talk.vtt'), { speaker: 'Alice' }))
    expect(text).toContain('hello there')
    expect(process.exitCode ?? 0).toBe(0)
  })
})
