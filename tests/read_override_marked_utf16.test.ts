/** `allow_large: true` on a Claude Code Read lifts the size refusal for a UTF-16 LE text file that starts with its byte order mark, which is full of NUL bytes yet reads as text. UTF-16 BE and UTF-32 files, an unmarked file with NUL bytes and a binary extension keep their refusal. Provenance: CAPTURE from a Read of a UTF-16 LE, a UTF-16 BE and a UTF-32 LE file in a Claude Code session: the first came back as text, the other two as text with NUL-spaced letters plus a note that the file is not UTF-8. The `allow_large` name is read off Claude Code's Read tool schema. Fixtures are HAND-DERIVED (synthetic lines, byte order marks from src/encoding.ts). */
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { makeHookEvent } from './helpers/hook-event.js'

let base = ''
let session = ''

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-marked-utf16-'))
  session = 'marked-utf16-' + crypto.randomUUID()
  vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'claudecode')
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(base, { recursive: true, force: true })
})

const LINES = Array.from({ length: 483 }, (_, i) => `line ${String(i + 1).padStart(3, '0')} `.padEnd(45, 'x'))
const TEXT = LINES.join('\r\n') + '\r\n'

function write(name: string, bytes: Buffer): string {
  const file = path.join(base, name)
  fs.writeFileSync(file, bytes)
  return file
}

function claudeRead(file: string, extra: Record<string, unknown> = {}): HookEvent {
  return makeHookEvent({ toolName: 'Read', toolInput: { file_path: file, ...extra }, sessionId: session, raw: { _tg_harness: 'claude' } })
}

const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(TEXT, 'utf16le')])
const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(TEXT, 'utf16le').swap16()])
const utf32le = Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), ...Array.from(TEXT, (ch) => Buffer.from([ch.charCodeAt(0), 0, 0, 0]))])
const unmarked = Buffer.from(TEXT, 'utf16le')

describe('allow_large on a marked UTF-16 text file', () => {
  for (const ext of ['txt', 'log']) {
    it(`a plain Read of a large .${ext} UTF-16 LE file is refused, the allow_large retry is not`, () => {
      const file = write(`notes.${ext}`, utf16le)
      expect(fs.statSync(file).size).toBeGreaterThan(40_000)
      expect(preReadHandler(claudeRead(file)).hookType).toBe('deny')
      expect(preReadHandler(claudeRead(file, { allow_large: true })).hookType).not.toBe('deny')
    })
  }

  for (const [label, bytes] of [['UTF-16 BE', utf16be], ['UTF-32 LE', utf32le], ['unmarked NUL-holding', unmarked]] as const) {
    it(`keeps the refusal for ${label} bytes`, () => {
      const file = write('notes.txt', bytes)
      expect(preReadHandler(claudeRead(file, { allow_large: true })).hookType).toBe('deny')
    })
  }

  it('keeps the refusal for a binary extension that starts with the UTF-16 LE mark', () => {
    const file = write('image.png', utf16le)
    expect(preReadHandler(claudeRead(file, { allow_large: true })).hookType).toBe('deny')
  })
})
