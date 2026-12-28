/** Shared decompression bounds for zip-format archives (.zip/.jar/.whl/.vsix/.nupkg, and the .docx/.pptx/.xlsx OOXML formats, which are all ZIP containers under the hood). fflate's `unzipSync` (with or without a `filter`) allocates a selected member's *entire* decompressed output in one shot with no cap. DEFLATE's worst-case compression ratio is ~1032:1, so even a compressed-input size cap leaves decompression itself unbounded: a compliant, capped archive can still expand toward tens of gigabytes once inflated. Capping the on-disk size alone (as the old `MAX_OOXML_INPUT_BYTES` check did) only halves the problem. A filter callback sees each entry's declared `originalSize` before deciding whether to extract it, which looks like a second, cheap way to reject an oversized entry up front -- but that field lives in the archive's own central directory, is attacker-controlled, and can understate the truth. Gating on it alone is theatre: a crafted entry can declare a small size and still inflate to gigabytes once actually decompressed. `unzipBounded` below still uses the declared size as a fast, cheap first check (skip the CPU of decompressing something already over budget), but the check that actually holds is on the real bytes produced as decompression streams out. To get that real-time check without pulling in a hand-rolled ZIP parser, this drives fflate's low-level streaming API (`Unzip` + `UnzipInflate`) by hand, feeding the archive's bytes in small slices rather than one big push. `Unzip.push()` only decompresses the slice of compressed bytes it was just handed, so the amount any single call can produce is bounded by (slice size * worst-case ratio), not by the archive's declared or actual total -- a running total checked after every slice catches an entry that lied about its declared size, and never holds more than a slice's worth of over-cap output before throwing, let alone the full bomb. */

// DEFLATE's worst-case compression ratio is ~1032:1, so capping the compressed input bounds eager, unstreamed decompression to a worst case of tens of GB instead of fully unbounded -- a sanity cap against a malformed/crafted file, not on its own a hardened defense. See the module doc comment above for why MAX_ZIP_OUTPUT_BYTES is the check that actually holds.
export const MAX_ZIP_INPUT_BYTES = 50 * 1024 * 1024

// How much decompressed output a single archive read may produce in total, across every entry unzipBounded is asked to extract. Generous for a legitimate document: OOXML content (XML parts) compresses well, but the bulk of a real .docx/.pptx/.xlsx's size is usually already-compressed embedded media, which expands close to 1:1.
export const MAX_ZIP_OUTPUT_BYTES = 500 * 1024 * 1024

/** The most entries a zip listing names. The input cap alone lets a 50 MB archive hold about a million entries, each one a line of output; past this the listing says it was cut. */
export const MAX_ZIP_LISTED_ENTRIES = 10_000

/** How many compressed bytes `unzipBounded` feeds fflate's streaming decompressor per call. Caps how much over-budget output a single slice can produce before the running-total check fires (worst case: this many bytes times DEFLATE's ~1032:1 ratio), independent of the archive's own size. */
// Type-only, so it is erased at build time: this module deliberately takes fflate as a parameter rather than importing it, so each caller keeps its own lazy loader and its own "fflate is not installed" message. The handler signature has to name fflate's real error type rather than `unknown`, because strictFunctionTypes compares parameters contravariantly and `unknown` is not assignable to `FlateError | null`.
import type { FlateError, UnzipDecoderConstructor } from 'fflate'

import { DocumentRefusedError } from './document_refusal.js'
import { echoedValue } from './hint_suggestion_guard.js'

const STREAM_CHUNK_BYTES = 64 * 1024

interface UnzipStreamFile {
  readonly name: string
  readonly compression: number
  readonly originalSize?: number
  ondata: (err: FlateError | null, data: Uint8Array<ArrayBuffer>, final: boolean) => void
  start: () => void
  // fflate's UnzipFile declares terminate as required, so the structural type has to carry it for the module to be assignable here, even though unzipBounded aborts by flag rather than by calling it.
  terminate: () => void
}

interface UnzipStreamHandle {
  onfile: (file: UnzipStreamFile) => void
  push: (chunk: Uint8Array, final: boolean) => void
  register: (decoder: UnzipDecoderConstructor) => void
}

/** The subset of fflate's module surface `unzipBounded` needs, resolved by each caller's own lazy loader (whose "fflate isn't installed" message differs per command). */
export interface ZipStreamModule {
  Unzip: new (cb: (file: UnzipStreamFile) => void) => UnzipStreamHandle
  UnzipInflate: UnzipDecoderConstructor
  // Used only to validate the archive is well-formed before streaming it (see the well-formedness check in unzipBounded below) -- never to decompress; the filter always returns false.
  unzipSync: (data: Uint8Array, opts?: { filter?: (file: { name: string }) => boolean }) => Record<string, Uint8Array>
}

/** Thrown when an entry's real decompressed byte count -- not just its declared size -- exceeds `limitBytes`. `decompressedSoFarBytes` is a lower bound on the entry's true size: extraction stops the moment the running total crosses the limit, so the final size is never actually known. */
export class ZipOutputTooLargeError extends DocumentRefusedError {
  constructor(entryName: string, limitBytes: number, decompressedSoFarBytes: number) {
    super(
      `zip entry ${echoedValue(entryName)} is over the ${Math.round(limitBytes / (1024 * 1024))}MB decompressed-size limit ` +
        `(over ${Math.round(decompressedSoFarBytes / (1024 * 1024))}MB decompressed so far)`,
      'ZipOutputTooLargeError',
    )
  }
}

/** Thrown when a zip-format archive's on-disk (compressed) size exceeds `MAX_ZIP_INPUT_BYTES`, before any of it is read into memory. Mirrors {@link ZipOutputTooLargeError}'s message style. */
export class ZipInputTooLargeError extends DocumentRefusedError {
  constructor(filePath: string, sizeBytes: number, limitBytes: number) {
    super(
      `${filePath} is ${Math.round(sizeBytes / (1024 * 1024))}MB, over the ${Math.round(limitBytes / (1024 * 1024))}MB limit for zip-format archives`,
      'ZipInputTooLargeError',
    )
  }
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** Decompresses the entries `shouldExtract` selects out of a zip-format archive, enforcing `limitBytes` against the *actual* cumulative decompressed byte count across every extracted entry as it streams out, not just each entry's declared size. Entries `shouldExtract` rejects are never decompressed at all (fflate's streaming class simply skips a file whose `start()` is never called), the same trick `listZipEntries`'s always-false `filter` uses for `unzipSync`. Throws {@link ZipOutputTooLargeError} on an over-budget entry, or fflate's own error for a malformed archive / unsupported compression method (mirroring `unzipSync`'s throw behavior). */
export function unzipBounded(
  mod: ZipStreamModule,
  data: Uint8Array,
  opts: { limitBytes: number; shouldExtract: (name: string) => boolean },
): Record<string, Uint8Array> {
  // fflate's low-level `Unzip` streaming class parses forward from local file headers and never validates the end-of-central-directory record the way `unzipSync` does, so garbage input that contains no recognizable local file header silently yields zero entries instead of throwing. Reuse `unzipSync`'s own well-formedness check (its `filter` never returns true, so it never decompresses anything) to keep "malformed archive" behavior identical to before.
  mod.unzipSync(data, { filter: () => false })

  const state: ExtractState = { results: {}, totalDecompressed: 0, firstError: undefined }
  const onFile = extractionHandler(opts, state)
  const directory = readCentralDirectory(data)
  if (directory === null) pushWholeArchive(mod, data, onFile, state)
  else pushDirectoryEntries(mod, data, directory, opts, onFile, state)
  if (state.firstError !== undefined) throw state.firstError
  return state.results
}

interface ExtractState {
  results: Record<string, Uint8Array>
  totalDecompressed: number
  firstError: Error | undefined
}

/** The per-entry callback both reading paths hand to fflate: the declared-size check, then the running total of bytes really produced. */
function extractionHandler(opts: { limitBytes: number; shouldExtract: (name: string) => boolean }, state: ExtractState): (file: UnzipStreamFile) => void {
  return (file) => {
    if (state.firstError !== undefined || !opts.shouldExtract(file.name)) return
    if (typeof file.originalSize === 'number' && state.totalDecompressed + file.originalSize > opts.limitBytes) {
      state.firstError = new ZipOutputTooLargeError(file.name, opts.limitBytes, state.totalDecompressed + file.originalSize)
      return
    }
    const chunks: Uint8Array[] = []
    let entryTotal = 0
    file.ondata = (err, chunk, final) => {
      if (state.firstError !== undefined) return
      if (err) {
        state.firstError = err instanceof Error ? err : new Error(String(err))
        return
      }
      entryTotal += chunk.length
      state.totalDecompressed += chunk.length
      if (state.totalDecompressed > opts.limitBytes) {
        state.firstError = new ZipOutputTooLargeError(file.name, opts.limitBytes, state.totalDecompressed)
        return
      }
      chunks.push(chunk)
      if (final) state.results[file.name] = concatChunks(chunks, entryTotal)
    }
    file.start()
  }
}

/** Feeds `bytes` to `unzip` in slices of STREAM_CHUNK_BYTES, stopping at the first error. `final` marks the last slice as the end of the input. */
function pushSliced(unzip: UnzipStreamHandle, bytes: Uint8Array, final: boolean, state: ExtractState): void {
  let offset = 0
  for (;;) {
    const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.length)
    const isFinal = end >= bytes.length
    unzip.push(bytes.subarray(offset, end), final && isFinal)
    offset = end
    if (state.firstError !== undefined || isFinal) return
  }
}

/** The scanning path, for an archive with no usable central directory: fflate walks the local headers from the front and finds the end of an entry that carries no size by looking for the next zip signature, so an entry that holds another archive can be cut short. */
function pushWholeArchive(mod: ZipStreamModule, data: Uint8Array, onFile: (file: UnzipStreamFile) => void, state: ExtractState): void {
  const unzip = new mod.Unzip(onFile)
  unzip.register(mod.UnzipInflate)
  pushSliced(unzip, data, true, state)
}

interface DirectoryRow {
  localOffset: number
  compressedSize: number
  uncompressedSize: number
}

const LOCAL_HEADER_BYTES = 30
const CENTRAL_ROW_BYTES = 46
const ZIP64_MARKER = 0xffffffff

/** The central directory's rows, or null when the archive needs the scanning path (zip64 values, or no end record). Throws for a directory that cannot be right: a row that is not a row, or one whose bytes run past the file. Sizes are only ever used to find where an entry's bytes end; what really comes out is still counted against the limit. */
function readCentralDirectory(data: Uint8Array): DirectoryRow[] | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let eocd = -1
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null
  const count = view.getUint16(eocd + 10, true)
  const directorySize = view.getUint32(eocd + 12, true)
  const directoryOffset = view.getUint32(eocd + 16, true)
  if (count === 0xffff || directorySize === ZIP64_MARKER || directoryOffset === ZIP64_MARKER) return null
  if (directoryOffset + directorySize > eocd) throw new Error('zip central directory lies outside the file')
  const rows: DirectoryRow[] = []
  let pos = directoryOffset
  for (let n = 0; n < count; n++) {
    if (pos + CENTRAL_ROW_BYTES > eocd || view.getUint32(pos, true) !== 0x02014b50) throw new Error('zip central directory row is malformed')
    const row = {
      compressedSize: view.getUint32(pos + 20, true),
      uncompressedSize: view.getUint32(pos + 24, true),
      localOffset: view.getUint32(pos + 42, true),
    }
    if (row.compressedSize === ZIP64_MARKER || row.uncompressedSize === ZIP64_MARKER || row.localOffset === ZIP64_MARKER) return null
    rows.push(row)
    pos += CENTRAL_ROW_BYTES + view.getUint16(pos + 28, true) + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true)
  }
  return rows
}

/** An entry name the way fflate reads it from a local header: UTF-8 when bit 11 of the flags is set, Latin-1 otherwise. */
function localEntryName(header: Uint8Array, flags: number, nameLength: number): string {
  const nameBytes = header.subarray(LOCAL_HEADER_BYTES, LOCAL_HEADER_BYTES + nameLength)
  if ((flags & 0x800) !== 0) return new TextDecoder('utf-8').decode(nameBytes)
  let name = ''
  for (const byte of nameBytes) name += String.fromCharCode(byte)
  return name
}

/** Reads each entry the directory lists, giving fflate a copy of its local header with the sizes filled in from the directory and the data-descriptor flag cleared, so fflate reads exactly that many bytes rather than looking for the next signature. Refuses two entries whose bytes overlap, a row that points outside the file, and a size that runs past the end. */
function pushDirectoryEntries(
  mod: ZipStreamModule,
  data: Uint8Array,
  rows: readonly DirectoryRow[],
  opts: { shouldExtract: (name: string) => boolean },
  onFile: (file: UnzipStreamFile) => void,
  state: ExtractState,
): void {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const spans = rows.map((row) => {
    if (row.localOffset + LOCAL_HEADER_BYTES > data.length || view.getUint32(row.localOffset, true) !== 0x04034b50) {
      throw new Error('zip central directory points outside the file')
    }
    const headerEnd = row.localOffset + LOCAL_HEADER_BYTES + view.getUint16(row.localOffset + 26, true) + view.getUint16(row.localOffset + 28, true)
    const dataEnd = headerEnd + row.compressedSize
    if (dataEnd > data.length) throw new Error('zip entry runs past the end of the file')
    return { row, headerEnd, dataEnd }
  })
  const byOffset = [...spans].sort((a, b) => a.row.localOffset - b.row.localOffset)
  for (let i = 1; i < byOffset.length; i++) {
    if (byOffset[i]!.row.localOffset < byOffset[i - 1]!.dataEnd) throw new Error('zip entries overlap')
  }
  for (const { row, headerEnd, dataEnd } of spans) {
    if (state.firstError !== undefined) return
    const header = new Uint8Array(data.subarray(row.localOffset, headerEnd))
    const headerView = new DataView(header.buffer)
    const flags = headerView.getUint16(6, true)
    const name = localEntryName(header, flags, headerView.getUint16(26, true))
    if (!opts.shouldExtract(name)) continue
    if (row.compressedSize === 0) {
      // fflate reports an entry only once a byte follows its header, and this one has none.
      if (row.uncompressedSize !== 0) throw new Error('zip entry has no data but a size')
      state.results[name] = new Uint8Array(0)
      continue
    }
    headerView.setUint16(6, flags & ~0x8, true)
    headerView.setUint32(18, row.compressedSize, true)
    headerView.setUint32(22, row.uncompressedSize, true)
    const unzip = new mod.Unzip(onFile)
    unzip.register(mod.UnzipInflate)
    unzip.push(header, false)
    pushSliced(unzip, data.subarray(headerEnd, dataEnd), true, state)
  }
}
