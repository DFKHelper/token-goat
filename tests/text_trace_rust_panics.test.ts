// Checks that `trace` lists two Rust panics printed back to back as two blocks.

// Fixture provenance: FORMAT-DERIVED, the default panic hook header read off RUST_PANIC_HEADER_RE.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cmdTrace } from '../src/text_trace.js'

import { captureStdout } from './helpers/capture-stdout.js'

let dir: string

function write(name: string, text: string): string {
  const file = path.join(dir, name)
  writeFileSync(file, text, 'utf-8')
  return file
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-text-rust-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('trace lists Rust panics separately', () => {
  it('stops a panic message at the next panic header, so two panics are two blocks', () => {
    const text = [
      "thread 'tests::a' panicked at src/a.rs:1:2:",
      'first failure',
      "thread 'tests::b' panicked at src/b.rs:3:4:",
      'second failure',
      '',
    ].join('\n')
    const out = captureStdout(() => cmdTrace(write('two.txt', text), { json: true }))
    const parsed = JSON.parse(out) as { tracebacks: Array<{ exception: string; frames: Array<{ file: string }> }> }
    expect(parsed.tracebacks.map((t) => t.exception)).toEqual(['first failure', 'second failure'])
    expect(parsed.tracebacks.map((t) => t.frames[0]?.file)).toEqual(['src/a.rs', 'src/b.rs'])
  })

  it('keeps a multi-line panic message whole inside its one block', () => {
    const text = [
      "thread 'tests::a' panicked at src/a.rs:1:2:",
      'assertion failed',
      '  left: 2',
      '  right: 3',
      '',
    ].join('\n')
    const out = captureStdout(() => cmdTrace(write('one.txt', text), { json: true }))
    const parsed = JSON.parse(out) as { tracebacks: Array<{ exception: string }> }
    expect(parsed.tracebacks.map((t) => t.exception)).toEqual(['assertion failed left: 2 right: 3'])
  })
})
