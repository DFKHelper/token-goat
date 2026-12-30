/** A picture of about 60 KB or less was decoded as text and stored as cross-session evidence, so a second session reading the same unchanged picture was told a full read was probably not needed and to run an outline on it. Pictures, icons, fonts, PDFs, archives and any file with a zero byte left in its text are not evidence; text, UTF-16 text and SVG still are. Fixture provenance: HAND-DERIVED for every byte string below except the PNG, which sharp encodes. The ICO bytes are the ICONDIR header the ICO format defines (reserved 0, type 1, one image) followed by its entry, built here; the PDF is the "%PDF-1.4" header line with ASCII text and no zero byte, so only its extension keeps it out; the zero-byte file is arbitrary bytes with a NUL near its start; the UTF-16LE file is a byte-order mark FF FE (U+FEFF as UTF-16LE) over a body written here. The Read events carry the shape src/relay.ts builds for Claude Code's Read (tool_input.file_path, cwd, session id), as in tests/cross_session_evidence_file_text.test.ts; the real file text is read from disk by the handler, never posted as a placeholder. */
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'

import { decodeSource } from '../src/encoding.js'
import { buildDeltaCapsule, findVerifiedFileEvidence, recordEvidence } from '../src/evidence_cache.js'
import { normalizePath } from '../src/paths.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { clearModuleCaches } from '../src/reset.js'

const tmpDirs: string[] = []

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-evidence-nontext-'))
  tmpDirs.push(repo)
  fs.writeFileSync(path.join(repo, '.git'), '')
  return repo
}

function readEvent(eventName: 'pre_tool_use' | 'post_tool_use', sessionId: string, filePath: string, repo: string): HookEvent {
  return { eventName, toolName: 'Read', toolInput: { file_path: filePath }, sessionId, agentId: undefined, raw: { cwd: repo } }
}

beforeEach(() => {
  process.env.TOKEN_GOAT_CROSS_SESSION_READ_DEDUP = '1'
  clearModuleCaches()
})

afterEach(() => {
  delete process.env.TOKEN_GOAT_CROSS_SESSION_READ_DEDUP
  clearModuleCaches()
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function icoBytes(): Buffer {
  const header = Buffer.from([0, 0, 1, 0, 1, 0])
  const entry = Buffer.alloc(16)
  entry[0] = 16
  entry[1] = 16
  entry.writeUInt16LE(1, 4)
  entry.writeUInt16LE(32, 6)
  return Buffer.concat([header, entry, Buffer.alloc(64, 0x7f)])
}

async function pngBytes(): Promise<Buffer> {
  return sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer()
}

function stored(repo: string, file: string, bytes: Buffer): boolean {
  return findVerifiedFileEvidence(repo, file, decodeSource(bytes)) !== null
}

function recordInSessionA(name: string, bytes: Buffer): { repo: string; file: string } {
  const repo = makeRepo()
  const file = path.join(repo, name)
  fs.writeFileSync(file, bytes)
  postReadHandler(readEvent('post_tool_use', 'session-a', file, repo))
  return { repo, file }
}

function secondSessionHint(repo: string, file: string): string | undefined {
  const out = preReadHandler(readEvent('pre_tool_use', 'session-b', file, repo))
  return out.hookType === 'context' ? out.context : undefined
}

describe('cross-session evidence is kept for text only', () => {
  const notText: Array<[string, string, () => Promise<Buffer> | Buffer]> = [
    ['a PNG picture', 'shot.png', pngBytes],
    ['an ICO icon', 'favicon.ico', icoBytes],
    ['a PDF with no zero byte', 'paper.pdf', () => Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n')],
    ['a file with a zero byte near its start', 'blob.dat2', () => Buffer.concat([Buffer.from('MZ'), Buffer.alloc(8, 0), Buffer.from('rest of the text')])],
    ['a font', 'face.woff', () => Buffer.concat([Buffer.from('wOFF'), Buffer.from([0, 1, 0, 0]), Buffer.from('rest of the font header')])],
  ]

  it.each(notText)('stores nothing for %s and gives a second session no hint', async (_label, name, make) => {
    const bytes = await make()
    const { repo, file } = recordInSessionA(name, bytes)

    expect(stored(repo, file, bytes)).toBe(false)
    expect(secondSessionHint(repo, file) ?? '').not.toMatch(/cross-session evidence/)
    expect(buildDeltaCapsule(repo)).toBeNull()
  })

  it('does not list a picture row an earlier version stored as changed evidence', async () => {
    const repo = makeRepo()
    const file = path.join(repo, 'old.png')
    const bytes = await pngBytes()
    fs.writeFileSync(file, bytes)
    recordEvidence({ projectRoot: repo, source: normalizePath(file), representation: 'file', text: decodeSource(bytes), sessionKey: 'session-a' })
    expect(stored(repo, file, bytes)).toBe(true)

    expect(buildDeltaCapsule(repo)).toBeNull()
  })

  const text: Array<[string, string, Buffer]> = [
    ['a text file', 'notes.txt', Buffer.from('plain notes\nsecond line\n')],
    ['a UTF-16 text file', 'build.ps1', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Output "built"\r\n', 'utf16le')])],
    ['an SVG', 'logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>\n')],
  ]

  it.each(text)('still stores %s and tells a second session', (_label, name, bytes) => {
    const { repo, file } = recordInSessionA(name, bytes)

    expect(stored(repo, file, bytes)).toBe(true)
    expect(secondSessionHint(repo, file) ?? '').toMatch(/cross-session evidence/)
  })
})
