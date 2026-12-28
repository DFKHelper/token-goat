import { describe, it, expect } from 'vitest'
import { zipSync, strToU8, unzipSync, Unzip, UnzipInflate } from 'fflate'

import { unzipBounded, ZipOutputTooLargeError, type ZipStreamModule } from '../src/zip_bounds.js'
import { buildLyingSizeZip, buildStreamedZip, withCorruptDeflateStream, zeroPayload } from './helpers/zip_bomb_fixture.js'

const fflateModule: ZipStreamModule = { Unzip, UnzipInflate, unzipSync }

const lyingBomb = (): Uint8Array => withCorruptDeflateStream(buildLyingSizeZip('bomb.bin', new Uint8Array(1024), 40 * 1024 * 1024), 'bomb.bin')

describe('unzipBounded', () => {
  it('extracts a normal small archive correctly (no false positive)', () => {
    const zip = zipSync({
      'a.txt': strToU8('hello world\n'),
      'b.txt': strToU8('goodbye\n'),
    })

    const result = unzipBounded(fflateModule, zip, { limitBytes: 10 * 1024 * 1024, shouldExtract: () => true })

    expect(Buffer.from(result['a.txt']).toString('utf-8')).toBe('hello world\n')
    expect(Buffer.from(result['b.txt']).toString('utf-8')).toBe('goodbye\n')
  })

  it('skips entries shouldExtract rejects, decompressing only the selected one', () => {
    const zip = zipSync({
      'a.txt': strToU8('hello\n'),
      'b.txt': strToU8('goodbye\n'),
    })

    const result = unzipBounded(fflateModule, zip, { limitBytes: 10 * 1024 * 1024, shouldExtract: (name) => name === 'a.txt' })

    expect(Object.keys(result)).toEqual(['a.txt'])
  })

  it('rejects an entry whose declared size alone already exceeds the limit, via the fast declared-size check, without decompressing it', () => {
    // A 1KB payload declaring 40MB in both headers, with its DEFLATE stream corrupted: inflating it first would throw a different error, so a ZipOutputTooLargeError proves the declared-size check ran before any decompression.
    const zip = lyingBomb()

    expect(() => unzipBounded(fflateModule, zip, { limitBytes: 1024 * 1024, shouldExtract: () => true })).toThrow(ZipOutputTooLargeError)
  })

  it('reports the limit and the declared size in the fast-path error message', () => {
    const zip = lyingBomb()
    let caught: Error | undefined
    try {
      unzipBounded(fflateModule, zip, { limitBytes: 1024 * 1024, shouldExtract: () => true })
    } catch (err) {
      caught = err as Error
    }
    expect(caught).toBeInstanceOf(ZipOutputTooLargeError)
    expect(caught?.message).toMatch(/bomb\.bin.*over the 1MB decompressed-size limit/)
  })

  it('rejects an entry that LIES about its declared size, via the real-time running-total check, catching it long before the real payload is fully decompressed', () => {
    // The declared size (100 bytes) is comfortably under the limit, so the fast declared-size check alone would wave this straight through -- exactly the "theatre" failure mode. The real decompressed content is 60MB of zeros. If unzipBounded only checked the declared field, this would fully decompress (or attempt to allocate) 60MB; it must instead be caught by the running total as the real bytes stream out.
    const realPayload = zeroPayload(60)
    const zip = buildLyingSizeZip('lying.bin', realPayload, 100)

    let caught: Error | undefined
    try {
      unzipBounded(fflateModule, zip, { limitBytes: 1024 * 1024, shouldExtract: () => true })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).toBeInstanceOf(ZipOutputTooLargeError)
    // Proves early abort, not full materialization: the running total at the moment of the throw is a small multiple of the 1MB limit (bounded by one stream chunk's worst-case expansion), nowhere close to the real 60MB payload. A bound gated only on the declared 100-byte field would never have thrown at all.
    const match = /over (\d+)MB decompressed so far/.exec((caught as Error).message)
    expect(match).not.toBeNull()
    const decompressedSoFarMB = Number(match?.[1])
    expect(decompressedSoFarMB).toBeGreaterThanOrEqual(1)
    expect(decompressedSoFarMB).toBeLessThan(30) // real payload is 60MB; this proves it never got close
  })

  describe('an archive written to a stream, whose entries carry no size in their local header', () => {
    const inner = zipSync({ 'inner/part.xml': strToU8('<w:document>inner</w:document>') }, { level: 0 })
    const all = { limitBytes: 1024 * 1024, shouldExtract: () => true }
    const caught = (zip: Uint8Array, opts = all): Error | undefined => {
      try {
        unzipBounded(fflateModule, zip, opts)
      } catch (err) {
        return err as Error
      }
      return undefined
    }

    it('reads a Word file with another Word file stored inside', () => {
      const outer = buildStreamedZip([
        { name: 'word/document.xml', data: strToU8('<w:document>outer</w:document>') },
        { name: 'word/embeddings/Attached.docx', data: inner },
        { name: 'word/styles.xml', data: strToU8('<w:styles/>') },
      ])
      const out = unzipBounded(fflateModule, outer, all)
      expect(Object.keys(out)).toEqual(['word/document.xml', 'word/embeddings/Attached.docx', 'word/styles.xml'])
      expect(Buffer.from(out['word/embeddings/Attached.docx']).equals(Buffer.from(inner))).toBe(true)
      expect(Buffer.from(out['word/styles.xml']).toString()).toBe('<w:styles/>')
      expect(Buffer.from(out['word/document.xml']).toString()).toBe('<w:document>outer</w:document>')
    })

    it('reads a stored entry that holds another archive', () => {
      const outer = buildStreamedZip([{ name: 'lib/inner.zip', data: inner, method: 0 }, { name: 'README.md', data: strToU8('hello') }])
      const out = unzipBounded(fflateModule, outer, all)
      expect(Buffer.from(out['lib/inner.zip']).equals(Buffer.from(inner))).toBe(true)
      expect(Buffer.from(out['README.md']).toString()).toBe('hello')
    })

    it('still refuses an archive whose directory names a smaller size than its data unpacks to', () => {
      const zip = buildStreamedZip([{ name: 'bomb.bin', data: zeroPayload(8), central: { uncompressedSize: 100 } }])
      expect(caught(zip)).toBeInstanceOf(ZipOutputTooLargeError)
    })

    it('refuses an archive whose directory names a larger size than the limit', () => {
      const zip = buildStreamedZip([{ name: 'a.txt', data: strToU8('small'), central: { uncompressedSize: 8 * 1024 * 1024 } }])
      expect(caught(zip)).toBeInstanceOf(ZipOutputTooLargeError)
    })

    it('refuses two entries whose directory rows overlap', () => {
      const zip = buildStreamedZip([
        { name: 'a.txt', data: strToU8('first entry') },
        { name: 'b.txt', data: strToU8('second entry'), central: { localOffset: 0 } },
      ])
      expect(caught(zip)).toBeDefined()
    })

    it('refuses a directory row that points outside the file', () => {
      const zip = buildStreamedZip([{ name: 'a.txt', data: strToU8('first entry'), central: { localOffset: 1_000_000 } }])
      expect(caught(zip)).toBeDefined()
    })

    it('refuses a directory row whose compressed size runs past the end of the file', () => {
      const zip = buildStreamedZip([{ name: 'a.txt', data: strToU8('first entry'), central: { compressedSize: 5 * 1024 * 1024 } }])
      expect(caught(zip)).toBeDefined()
    })
  })

  it('rejects a malformed/corrupt zip, same as unzipSync', () => {
    const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    expect(() => unzipBounded(fflateModule, garbage, { limitBytes: 1024, shouldExtract: () => true })).toThrow()
  })
})
