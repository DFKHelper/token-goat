import * as zlib from 'node:zlib'

function u16(n: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n)
  return b
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}

/** Builds a single-entry zip-format archive whose local file header AND central directory record both declare `declaredUncompressedSize` bytes of content, while the entry's real DEFLATE stream, once actually decompressed, produces `realPayload.length` bytes -- a forged central directory, the same shape a real zip bomb can carry. fflate's zip reader does not verify CRC-32 on read, so this needs no checksum forgery to parse cleanly; only the size fields lie. Used to prove a decompression-size check that trusts the declared size alone is theatre: call with `declaredUncompressedSize` small and `realPayload` large, and a check gated only on the declared field will wave it through. */
export function buildLyingSizeZip(entryName: string, realPayload: Uint8Array, declaredUncompressedSize: number): Uint8Array {
  const nameBytes = Buffer.from(entryName, 'utf-8')
  const compressed = zlib.deflateRawSync(Buffer.from(realPayload.buffer, realPayload.byteOffset, realPayload.byteLength), { level: 1 })

  const localHeader = Buffer.concat([
    u32(0x04034b50),
    u16(20), // version needed to extract
    u16(0), // general purpose bit flag
    u16(8), // compression method: deflate
    u16(0), // last mod time
    u16(0), // last mod date
    u32(0), // crc-32 (unchecked by fflate's reader)
    u32(compressed.length), // compressed size (real)
    u32(declaredUncompressedSize), // uncompressed size (the lie)
    u16(nameBytes.length),
    u16(0), // extra field length
    nameBytes,
  ])

  const centralHeader = Buffer.concat([
    u32(0x02014b50),
    u16(20), // version made by
    u16(20), // version needed to extract
    u16(0), // general purpose bit flag
    u16(8), // compression method
    u16(0), // last mod time
    u16(0), // last mod date
    u32(0), // crc-32
    u32(compressed.length), // compressed size (real)
    u32(declaredUncompressedSize), // uncompressed size (the lie)
    u16(nameBytes.length),
    u16(0), // extra field length
    u16(0), // file comment length
    u16(0), // disk number start
    u16(0), // internal file attributes
    u32(0), // external file attributes
    u32(0), // relative offset of local header (single entry, starts at 0)
    nameBytes,
  ])

  const centralDirOffset = localHeader.length + compressed.length
  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0), // disk number
    u16(0), // disk where central directory starts
    u16(1), // central directory records on this disk
    u16(1), // total central directory records
    u32(centralHeader.length), // size of central directory
    u32(centralDirOffset), // offset of start of central directory
    u16(0), // comment length
  ])

  return new Uint8Array(Buffer.concat([localHeader, compressed, centralHeader, eocd]))
}

/** A `sizeMB` payload of zeros -- highly compressible, like a real zip bomb's source, and cheap to build (an already-zeroed buffer, no fill work). */
export function zeroPayload(sizeMB: number): Uint8Array {
  return new Uint8Array(sizeMB * 1024 * 1024)
}

/** A copy of a {@link buildLyingSizeZip} archive whose DEFLATE stream opens with the reserved block type 3, so inflating it throws. A reader that rejects the entry on its declared size never touches the stream; one that decompresses first fails with a different error, which is how a test pins the check order without timing anything. */
export function withCorruptDeflateStream(zip: Uint8Array, entryName: string): Uint8Array {
  const copy = new Uint8Array(zip)
  const streamStart = 30 + Buffer.byteLength(entryName, 'utf-8')
  copy[streamStart] = 0x07
  return copy
}

export interface StreamedZipEntry {
  name: string
  data: Uint8Array
  /** 0 stores the bytes, 8 deflates them (level 0, so a payload that is itself an archive keeps its signatures in the stream). Default 8. */
  method?: 0 | 8
  /** Replaces what the central directory says, to build a directory that lies. */
  central?: { compressedSize?: number; uncompressedSize?: number; localOffset?: number }
}

/** HAND-DERIVED from the zip format, APPNOTE.TXT 4.3.9 and 4.4.4: an archive written the way Python's zipfile and Info-ZIP write to a stream. Bit 3 is set, the local header holds zero sizes, and a data descriptor after each entry gives the real sizes, which the central directory repeats. Nothing in the local header says where an entry ends. */
export function buildStreamedZip(entries: readonly StreamedZipEntry[]): Uint8Array {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const method = entry.method ?? 8
    const raw = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength)
    const body = method === 8 ? zlib.deflateRawSync(raw, { level: 0 }) : raw
    const nameBytes = Buffer.from(entry.name, 'utf-8')
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(8), u16(method), u16(0), u16(0), u32(0), u32(0), u32(0), u16(nameBytes.length), u16(0), nameBytes,
      body,
      u32(0x08074b50), u32(0), u32(body.length), u32(raw.length),
    ])
    centrals.push(
      Buffer.concat([
        u32(0x02014b50), u16(20), u16(20), u16(8), u16(method), u16(0), u16(0), u32(0),
        u32(entry.central?.compressedSize ?? body.length), u32(entry.central?.uncompressedSize ?? raw.length),
        u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(entry.central?.localOffset ?? offset), nameBytes,
      ]),
    )
    locals.push(local)
    offset += local.length
  }
  const directory = Buffer.concat(centrals)
  const eocd = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(directory.length), u32(offset), u16(0)])
  return new Uint8Array(Buffer.concat([...locals, directory, eocd]))
}
