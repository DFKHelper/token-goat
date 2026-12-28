import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decodeDataSource, decodeSource, detectSourceEncoding, encodeSource } from '../src/encoding.js'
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

// Provenance: FORMAT-DERIVED. A label that the WHATWG Encoding Standard maps to UTF-16LE or UTF-16BE (https://encoding.spec.whatwg.org/#names-and-labels) sits on a first line of single-byte letters, which a UTF-16 file cannot have; the 0xF6 byte is o-umlaut in windows-1252, 0xB1 is a-ogonek in iso-8859-2, and 0x82 0xA0 is a hiragana letter in shift_jis (the same standard's index tables).
describe('a UTF-16 label on bytes that are one per letter is not believed', () => {
  const head = (label: string): Buffer => Buffer.from(`<?xml version="1.0" encoding="${label}"?>\n<root><city>`)
  const tail = Buffer.from('</city></root>\n')
  const doc = (label: string, middle: Buffer): Buffer => Buffer.concat([head(label), middle, tail])

  it.each(['utf-16', 'UTF-16', 'utf-16le', 'utf-16be', 'unicode', 'ucs-2', 'iso-10646-ucs-2'])('label %s with ASCII bytes', (label) => {
    expect(decodeDataSource(doc(label, Buffer.from('Cologne')))).toContain('<city>Cologne</city>')
  })

  it('label utf-16 with UTF-8 letters outside ASCII', () => {
    expect(decodeDataSource(doc('utf-16', Buffer.from('Köln €')))).toContain('<city>Köln €</city>')
  })

  it('label utf-16 with windows-1252 bytes', () => {
    expect(decodeDataSource(doc('utf-16', Buffer.from([0x4b, 0xf6, 0x6c, 0x6e])))).toContain('<city>Köln</city>')
  })

  it('a UTF-16 file with a mark reads as before', () => {
    const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<?xml version="1.0" encoding="utf-16"?><root><city>Köln</city></root>', 'utf16le')])
    expect(decodeDataSource(body)).toContain('<city>Köln</city>')
  })

  it('an iso-8859-2 or shift_jis label still counts', () => {
    expect(decodeDataSource(doc('iso-8859-2', Buffer.from([0xb1])))).toContain('<city>\u0105</city>')
    expect(decodeDataSource(doc('shift_jis', Buffer.from([0x82, 0xa0])))).toContain('<city>\u3042</city>')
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
