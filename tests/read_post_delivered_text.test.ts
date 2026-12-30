/** The post hook of a Read remembers the version the host delivered, never the file as it is on disk when the hook runs. Driven through the real preReadHandler and postReadHandler; the delivered text is the `file.content` of Claude Code's Read result. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sessionStateKey } from '../src/hook_registry.js'
import { invalidateConfigCache } from '../src/config.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { getFileServedOutputs } from '../src/session.js'
import { load as snapshotLoad } from '../src/snapshots.js'
import { makeHookEvent } from './helpers/hook-event.js'

let dir: string
let sid: string
let seq = 0

beforeEach(() => {
  clearModuleCaches()
  vi.stubEnv('TOKEN_GOAT_PROTECT_RECENT_READS', '0')
  invalidateConfigCache()
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-delivered-text-')))
  seq += 1
  sid = `delivered-text-${process.pid}-${seq}`
})

afterEach(() => {
  vi.unstubAllEnvs()
  invalidateConfigCache()
  clearModuleCaches()
  fs.rmSync(dir, { recursive: true, force: true })
})

interface Window {
  offset?: number
  limit?: number
}

const pre = (file: string, win: Window = {}): ReturnType<typeof preReadHandler> =>
  preReadHandler(makeHookEvent({ toolName: 'Read', toolInput: { file_path: file, ...win }, sessionId: sid }))

// FORMAT-DERIVED: tests/fixtures/claude_code_2_1_348/read_post_tool_use.json (see its PROVENANCE.tsv row); the content is plain text without line numbers.
function post(file: string, content: string | undefined, win: Window = {}, totalLines?: number): ReturnType<typeof postReadHandler> {
  const lines = content === undefined ? 0 : content.split('\n').length
  const startLine = win.offset ?? 1
  const toolResponse = content === undefined ? fs.readFileSync(file, 'utf8') : { type: 'text', file: { filePath: file, content, numLines: lines, startLine, totalLines: totalLines ?? lines + startLine - 1 } }
  return postReadHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file, ...win }, sessionId: sid, raw: { tool_response: toolResponse } }))
}

// HAND-DERIVED: 30 numbered lines, well over the 512-byte floor a served record needs.
const lineText = (n: number): string => `line ${n} of the notes, with enough words to give the file some weight`
const baseLines = Array.from({ length: 30 }, (_, i) => lineText(i + 1))

function write(name: string, text: string | Buffer): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, text)
  return file
}

const snapshotOf = (file: string): Buffer | null => snapshotLoad(sessionStateKey(makeHookEvent({ sessionId: sid })), normalizePath(file))

describe('a file that moved between the host read and the post hook', () => {
  it('grown: stores no snapshot or served record, and the next Read runs', () => {
    const delivered = baseLines.join('\n') + '\n'
    const file = write('grown.md', delivered)
    expect(pre(file).hookType).not.toBe('deny')
    fs.appendFileSync(file, 'a line added after the host read\n')
    post(file, delivered)
    expect(snapshotOf(file)).toBeNull()
    expect(getFileServedOutputs(file)).toEqual([])
    expect(pre(file).hookType).not.toBe('deny')
  })

  it('changed inside the delivered lines: stores nothing, and the next Read runs', () => {
    const delivered = baseLines.join('\n') + '\n'
    const file = write('changed.md', delivered)
    expect(pre(file).hookType).not.toBe('deny')
    // HAND-DERIVED: the same byte count, so only the text can tell the version apart.
    fs.writeFileSync(file, delivered.replace('line 7 of', 'LINE 7 of'))
    post(file, delivered)
    expect(snapshotOf(file)).toBeNull()
    expect(getFileServedOutputs(file)).toEqual([])
    expect(pre(file).hookType).not.toBe('deny')
  })

  it('a ranged read whose window changed stores no served record', () => {
    const file = write('window.md', baseLines.join('\n') + '\n')
    const win = { offset: 3, limit: 20 }
    pre(file, win)
    const delivered = baseLines.slice(2, 22).join('\n')
    fs.writeFileSync(file, baseLines.map((l, i) => (i === 9 ? l.replace('line', 'LINE') : l)).join('\n') + '\n')
    post(file, delivered, win, 30)
    expect(getFileServedOutputs(file)).toEqual([])
  })
})

describe('an unchanged file read twice', () => {
  const cases: Array<[string, (text: string) => string | Buffer]> = [
    ['LF', (t) => t],
    ['CRLF', (t) => t.replace(/\n/g, '\r\n')],
    ['a byte order mark', (t) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(t)])],
    ['no final line break', (t) => t.replace(/\n$/, '')],
    ['CRLF and no final line break', (t) => t.replace(/\n$/, '').replace(/\n/g, '\r\n')],
  ]
  for (const [name, shape] of cases) {
    it(`is still refused as unchanged, whole read, ${name}`, () => {
      const text = baseLines.join('\n') + '\n'
      const file = write('same.md', shape(text))
      expect(pre(file).hookType).not.toBe('deny')
      post(file, text)
      expect(snapshotOf(file)).not.toBeNull()
      expect(getFileServedOutputs(file).length).toBe(1)
      expect(pre(file).hookType).toBe('deny')
    })

    it(`keeps the served record of a ranged read, ${name}`, () => {
      const file = write('ranged.md', shape(baseLines.join('\n') + '\n'))
      const win = { offset: 3, limit: 20 }
      pre(file, win)
      post(file, baseLines.slice(2, 22).join('\n'), win, 30)
      expect(getFileServedOutputs(file).length).toBe(1)
    })
  }

  it('a payload without text behaves as today', () => {
    const text = baseLines.join('\n') + '\n'
    const file = write('plain.md', text)
    pre(file)
    fs.appendFileSync(file, 'added later\n')
    post(file, undefined)
    expect(snapshotOf(file)).not.toBeNull()
  })
})
