// A stored read copy of a UTF-16 file is decoded before it is diffed or checked for secrets, and an Edit whose multi-line old text uses LF still finds its place in a CRLF file. Provenance: HAND-DERIVED. The UTF-16 fixture is text re-encoded as UTF-16LE with the FF FE mark (how PowerShell 5.1 redirection writes it, no capture taken); the Edit payloads are the Claude Code shape (file_path, old_string, new_string) and the Copilot CLI shape as normalizePayload renames it (path, old_str, new_str, per COPILOT_CLI_INPUT_KEY_MAP in src/hooks_cli.ts).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { loadSnapshotDiff } from '../src/hooks_read_slice.js'
import { normalizePath } from '../src/paths.js'
import { load as snapshotLoad, store as snapshotStore } from '../src/snapshots.js'
import { preEditPlaceholderGuard } from '../src/write_guard_hooks.js'
import { locateEdit } from '../src/write_target.js'
import { makeHookEvent } from './helpers/hook-event.js'

const SECRET = `ghp_${'z'.repeat(36)}`

function utf16(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
}

let dir: string
let sid = 0

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-u16snap-')))
  sid += 1
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const key = (): string => `u16snap-${process.pid}-${sid}`

function lines(n: number): string {
  return Array.from({ length: n }, (_, i) => `row ${i}`).join('\n') + '\n'
}

describe('the stored copy of a UTF-16 file', () => {
  it('is diffed as text: no NUL, the changed line shown, an added secret masked', () => {
    const file = path.join(dir, 'notes.txt')
    const before = lines(40)
    fs.writeFileSync(file, utf16(before))
    snapshotStore(key(), normalizePath(file), fs.readFileSync(file))
    expect(snapshotLoad(key(), normalizePath(file))).not.toBeNull()
    fs.writeFileSync(file, utf16(before.replace('row 20\n', `row twenty\ntoken = ${SECRET}\n`)))
    const result = loadSnapshotDiff(key(), normalizePath(file), 'notes.txt')
    expect(result.kind).toBe('diff')
    if (result.kind !== 'diff') return
    expect(result.diff).not.toContain('\0')
    expect(result.diff).toContain('row twenty')
    expect(result.diff).not.toContain(SECRET)
  })

  it('an unchanged one is reported unchanged', () => {
    const file = path.join(dir, 'same.txt')
    fs.writeFileSync(file, utf16(lines(10)))
    snapshotStore(key(), normalizePath(file), fs.readFileSync(file))
    expect(loadSnapshotDiff(key(), normalizePath(file), 'same.txt').kind).toBe('unchanged')
  })

  it('holding a secret is not stored', () => {
    const file = path.join(dir, 'keys.txt')
    const stored = snapshotStore(key(), normalizePath(file), utf16(`a\ntoken = ${SECRET}\n`))
    expect(stored).toBeNull()
    expect(snapshotLoad(key(), normalizePath(file))).toBeNull()
  })

  it('a UTF-8 one still diffs as before', () => {
    const file = path.join(dir, 'plain.txt')
    const before = lines(40)
    fs.writeFileSync(file, before)
    snapshotStore(key(), normalizePath(file), fs.readFileSync(file))
    fs.writeFileSync(file, before.replace('row 20\n', 'row twenty\n'))
    const result = loadSnapshotDiff(key(), normalizePath(file), 'plain.txt')
    expect(result.kind).toBe('diff')
  })
})

describe('locateEdit on a CRLF file', () => {
  const crlf = 'one\r\ntwo\r\nthree\r\nfour\r\n'

  it('finds a multi-line old text written with LF', () => {
    expect(locateEdit({ fileText: crlf, oldString: 'two\nthree' })).toEqual({ startLine: 2, endLine: 3 })
  })

  it('finds one written with CRLF', () => {
    expect(locateEdit({ fileText: crlf, oldString: 'two\r\nthree' })).toEqual({ startLine: 2, endLine: 3 })
  })

  it('still refuses text that is absent or that occurs twice', () => {
    expect(locateEdit({ fileText: crlf, oldString: 'two\nfour' })).toBeNull()
    expect(locateEdit({ fileText: 'a\r\nb\r\na\r\nb\r\n', oldString: 'a\nb' })).toBeNull()
  })

  it('leaves an LF file as it was', () => {
    expect(locateEdit({ fileText: 'one\ntwo\nthree\n', oldString: 'two\nthree' })).toEqual({ startLine: 2, endLine: 3 })
  })
})

describe('the Edit content check on a CRLF file', () => {
  const body = '{\r\n  "a": 1,\r\n  "b": 2\r\n}\r\n'
  // The Edit would leave the JSON broken; the same edit on an LF file is refused by the syntax check.
  const broken = { old: '  "a": 1,\n  "b": 2', next: '  "a": 1,\n  "b": ' }
  const fine = { old: '  "a": 1,\n  "b": 2', next: '  "a": 1,\n  "b": 3' }

  const wires: ReadonlyArray<readonly [string, (file: string, edit: { old: string; next: string }) => HookEvent]> = [
    [
      'Claude Code',
      (file, edit) =>
        makeHookEvent({ toolName: 'Edit', toolInput: { file_path: file, old_string: edit.old, new_string: edit.next }, sessionId: 'test', raw: { cwd: dir } }),
    ],
    [
      'Copilot CLI',
      (file, edit) => {
        const wire = { session_id: 'test', cwd: dir, tool_name: 'Edit', tool_input: { path: file, old_str: edit.old, new_str: edit.next } }
        const normalized = normalizePayload(wire, 'copilot_cli') as Record<string, unknown>
        return makeHookEvent({ toolName: 'Edit', toolInput: normalized['tool_input'] as Record<string, unknown>, sessionId: 'test', raw: normalized })
      },
    ],
  ]

  for (const [host, build] of wires) {
    it(`${host}: an LF old text that breaks a CRLF JSON file is checked and refused like on an LF file`, () => {
      const lf = path.join(dir, 'lf.json')
      const cr = path.join(dir, 'cr.json')
      fs.writeFileSync(lf, body.replace(/\r\n/g, '\n'))
      fs.writeFileSync(cr, body)
      expect(preEditPlaceholderGuard(build(lf, broken)).hookType).not.toBe('pass')
      expect(preEditPlaceholderGuard(build(cr, broken)).hookType).not.toBe('pass')
    })

    it(`${host}: a sound edit to a CRLF file passes`, () => {
      const cr = path.join(dir, 'ok.json')
      fs.writeFileSync(cr, body)
      expect(preEditPlaceholderGuard(build(cr, fine)).hookType).toBe('pass')
    })
  }
})
