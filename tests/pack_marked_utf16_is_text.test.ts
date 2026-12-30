/** A UTF-16 or UTF-32 file that starts with its byte order mark is text, not a binary file, while an image, a zip and NUL-holding bytes without a mark stay skipped. Provenance: HAND-DERIVED. The byte order marks are those of the Unicode standard (FF FE, FE FF, FF FE 00 00, 00 00 FE FF) and the bodies are encoded here with Buffer, not with src/encoding.ts; the zip header is the PK 03 04 local file signature of the ZIP appnote. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { collectFiles, estimateBudget } from '../src/pack.js'

let tempDir: string

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pack-bom-'))
})
afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

const TEXT = 'Windows Registry Editor Version 5.00\r\n[HKEY_CURRENT_USER\\Software\\Demo]\r\n"Name"="hello"\r\n'

function utf16le(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
}
function utf16be(text: string): Buffer {
  const le = Buffer.from(text, 'utf16le')
  return Buffer.concat([Buffer.from([0xfe, 0xff]), le.swap16()])
}
function utf32(text: string, little: boolean): Buffer {
  const parts: Buffer[] = [Buffer.from(little ? [0xff, 0xfe, 0, 0] : [0, 0, 0xfe, 0xff])]
  for (const ch of text) {
    const b = Buffer.alloc(4)
    if (little) b.writeUInt32LE(ch.codePointAt(0)!)
    else b.writeUInt32BE(ch.codePointAt(0)!)
    parts.push(b)
  }
  return Buffer.concat(parts)
}

describe('a file with a byte order mark', () => {
  const cases: Array<[string, Buffer]> = [
    ['UTF-16LE', utf16le(TEXT)],
    ['UTF-16BE', utf16be(TEXT)],
    ['UTF-32LE', utf32(TEXT, true)],
    ['UTF-32BE', utf32(TEXT, false)],
  ]
  for (const [label, bytes] of cases) {
    it(`${label} is packed with its readable text`, () => {
      fs.writeFileSync(path.join(tempDir, 'demo.reg'), bytes)
      const result = collectFiles(tempDir, ['demo.reg'])
      expect(result.skipped).toEqual([])
      expect(result.files.map((f) => f.rel_path)).toEqual(['demo.reg'])
      expect(result.files[0]!.content).toBe(TEXT)
    })

    it(`${label} is counted by the size estimate from its decoded text`, () => {
      fs.writeFileSync(path.join(tempDir, 'demo.reg'), bytes)
      const result = estimateBudget(tempDir, ['demo.reg'])
      expect(result.skipped).toEqual([])
      expect(result.entries.map((e) => e.rel_path)).toEqual(['demo.reg'])
      expect(result.entries[0]!.lines).toBe(3)
    })
  }
})

describe('binary files stay skipped', () => {
  const blobs: Array<[string, string, Buffer]> = [
    ['png', 'a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52])],
    ['zip', 'a.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 0, 0, 1, 2, 3, 0, 0, 0])],
    ['NUL bytes with no mark', 'a.dat', Buffer.from([0x61, 0, 0x62, 0, 0x63, 0, 0x64, 0])],
    ['NUL bytes after a lone FF', 'b.dat', Buffer.from([0xff, 0x61, 0, 0x62, 0, 0x63, 0])],
  ]
  for (const [label, name, bytes] of blobs) {
    it(`${label} is not packed or counted`, () => {
      fs.writeFileSync(path.join(tempDir, name), bytes)
      expect(collectFiles(tempDir, [name]).files).toEqual([])
      expect(estimateBudget(tempDir, [name]).entries).toEqual([])
    })
  }
})
