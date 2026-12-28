import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decodeSource, detectSourceEncoding, encodeSource } from '../src/encoding.js'
import { runCsvProfile, runCsvQuery, runXmlQuery } from '../src/read_structured_data.js'

// Provenance: HAND-DERIVED. The bytes are written by hand: 0xF6 is o-umlaut and 0xE9 is e-acute in windows-1252 and ISO-8859-1 (the code charts at https://encoding.spec.whatwg.org/index-windows-1252.txt), and neither is a valid UTF-8 sequence on its own.
const CSV_1252 = Buffer.concat([Buffer.from('name,city\nAnna,K'), Buffer.from([0xf6]), Buffer.from('ln\nRen'), Buffer.from([0xe9]), Buffer.from(',Paris\n')])
const XML_LATIN1 = Buffer.concat([
  Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?>\n<root><city>K'),
  Buffer.from([0xf6]),
  Buffer.from('ln</city></root>\n'),
])

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function put(name: string, bytes: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'tg-data-enc-'))
  dirs.push(dir)
  const file = join(dir, name)
  writeFileSync(file, bytes)
  return file
}

function capture(run: () => number): { code: number; out: string } {
  const out: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk))
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const code = run()
  return { code, out: out.join('') }
}

describe('data readers decode what the file says it is', () => {
  it('csv-query reads a windows-1252 file', () => {
    const r = capture(() => runCsvQuery({ file: put('a.csv', CSV_1252), where: ['name=Anna'] }))
    expect(r.code).toBe(0)
    expect(r.out).toContain('Köln')
    expect(r.out).not.toContain('\uFFFD')
    const byCity = capture(() => runCsvQuery({ file: put('b.csv', CSV_1252), where: ['city=Köln'] }))
    expect(byCity.out).toContain('Anna')
  })

  it('csv-profile reads a windows-1252 file', () => {
    const r = capture(() => runCsvProfile({ file: put('a.csv', CSV_1252) }))
    expect(r.out).toContain('Köln')
    expect(r.out).toContain('René')
    expect(r.out).not.toContain('\uFFFD')
  })

  it('xml-query reads the encoding the declaration names', () => {
    const r = capture(() => runXmlQuery({ file: put('a.xml', XML_LATIN1), path: 'root/city' }))
    expect(r.code).toBe(0)
    expect(r.out).toContain('Köln')
    expect(r.out).not.toContain('\uFFFD')
  })

  it('still reads UTF-8 and a UTF-8 file with a mark as before', () => {
    const plain = capture(() => runCsvQuery({ file: put('u.csv', Buffer.from('name,city\nAnna,Köln\n')), where: ['city=Köln'] }))
    expect(plain.out).toContain('Köln')
    const marked = capture(() => runCsvQuery({ file: put('m.csv', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('name,city\nAnna,Köln\n')])), where: ['city=Köln'] }))
    expect(marked.out).toContain('Köln')
  })
})

describe('the shared decoder and the write commands keep their behaviour', () => {
  it('decodeSource still reads bytes that are not UTF-8 as UTF-8, so a write refuses to round-trip them', () => {
    const text = decodeSource(CSV_1252)
    expect(text).toBe(CSV_1252.toString('utf8'))
    expect(text).toContain('\uFFFD')
    // insert-section and the other writers compare this re-encoding with the bytes read and refuse a file that differs.
    expect(encodeSource(text, detectSourceEncoding(CSV_1252)).equals(CSV_1252)).toBe(false)
  })
})
