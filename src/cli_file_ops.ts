import * as fs from 'node:fs'
import * as path from 'node:path'

import { CliError, out } from './cli.js'
import { enqueueDirtyPathSafe } from './hooks_index.js'
import { buildLineDiff } from './hooks_read_slice.js'
import { fingerprintContent } from './fingerprint.js'
import {
  computeFileFingerprint,
  resolveSymbolMatch,
  symbolNamesInFile,
  upsertNote,
  WHOLE_FILE_NOTE_SYMBOL,
} from './notes.js'
import { dataDir } from './constants.js'
import { getFileEntry } from './index_reader.js'
import { isInsideRoot } from './path_containment.js'
import { displaySafeText, resolveIndexPath } from './paths.js'
import type { SymbolEntry } from './parser_types.js'
import { anchorLine, type NoteAnchor } from './project_memory.js'
import { findSpecSeparator, healStaleIndex } from './read_commands.js'
import { AMBIGUOUS_HEADING_LIMIT } from './read_section.js'
import { didYouMeanLines, filterSimilarHeadings, rankSimilarNames } from './read_suggest.js'
import { listSections, readSection } from './section_reader.js'
import { sourceLines } from './source_lines.js'
import { normalizeSourceText } from './source_text.js'
import { recordStat } from './stats.js'
import { redactReadText } from './fence_cap.js'
import { redactIfDotenv } from './dotenv_redact.js'
import {
  atomicWriteBytes,
  countNoun,
  decodeSource,
  detectSourceEncoding,
  encodeSource,
  isWindows,
  resolveSymlinkChain,
  sleepSync,
} from './util.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'
import { fileNotFoundError } from './could_not_read.js'
import { assertReadAllowed } from './read_deny.js'
import { redactOrWithhold } from './redact_or_withhold.js'
import { fenceFileText } from './untrusted_fence.js'

/** The one write path for these commands: the shared atomic writer, which writes through a symlink to the file it names. */
function atomicWriteBuffer(dest: string, data: Buffer): void {
  try {
    if (fs.statSync(dest).isDirectory()) {
      const e = Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${displaySafeText(dest)}'`), { code: 'EISDIR', path: dest }) as NodeJS.ErrnoException
      throw e
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  // The shared writer creates a missing parent directory; these commands never did, so a missing one stays an error.
  if (!fs.existsSync(path.dirname(resolveSymlinkChain(dest)))) {
    throw Object.assign(new Error(`ENOENT: no such file or directory, open ${echoedValue(dest)}`), { code: 'ENOENT', path: dest })
  }
  const target = resolveSymlinkChain(dest)
  const isNew = !fs.existsSync(target)
  atomicWriteBytes(dest, data)
  if (isNew && !isWindows() && !isInsideRoot(target, dataDir())) giveNewFileOrdinaryMode(target)
}

/** The shared writer creates every file at 0600, right for a file token-goat keeps; a project file it creates for the user takes the mode open(2) would give any editor, 0666 less the umask. An existing file keeps its own mode in the writer. */
function giveNewFileOrdinaryMode(file: string): void {
  let mask = 0o022
  try {
    mask = process.umask()
  } catch {
    // a worker thread cannot read the umask: the usual 022 stands
  }
  try {
    fs.chmodSync(file, 0o666 & ~mask)
  } catch {
    // the file was written; a refused mode change leaves it at 0600, which is the old behavior
  }
}

function mapFsError(e: unknown, src?: string, dest?: string, srcLabel = 'source'): never {
  const fe = e as NodeJS.ErrnoException
  if (fe.code === 'ENOENT') {
    const errPath = fe.path ?? ''
    const isSource = src !== undefined && path.resolve(errPath) === path.resolve(src)
    if (isSource) throw new CliError(`${/\bfile$/i.test(srcLabel) ? srcLabel : `${srcLabel} file`} not found: ${echoedValue(src)}`)
    const destDir = dest ? path.dirname(path.resolve(dest)) : path.dirname(path.resolve(errPath || '.'))
    throw new CliError(`destination directory does not exist: ${destDir}`)
  }
  if (fe.code === 'ENOTDIR') {
    if (src !== undefined && dest === undefined) {
      throw new CliError(`source path contains a file where a directory was expected: ${src}`)
    }
    throw new CliError(`destination path contains a file where a directory was expected: ${dest ?? fe.path ?? ''}`)
  }
  if (fe.code === 'EISDIR') {
    const errPath = fe.path ?? ''
    const isSource = src !== undefined && (errPath === '' || path.resolve(errPath) === path.resolve(src))
    if (isSource) throw new CliError(`source is a directory, not a file: ${echoedValue(src)}`)
    throw new CliError(`destination is a directory, not a file: ${echoedValue(dest ?? (errPath || '(unknown)'))}`)
  }
  if (fe.code === 'EACCES' || fe.code === 'EPERM') {
    if (src !== undefined && dest === undefined) {
      throw new CliError(`permission denied reading: ${src}`)
    }
    throw new CliError(`permission denied writing to: ${dest ?? fe.path ?? ''}`)
  }
  if (fe.code === 'EROFS') {
    throw new CliError(`filesystem is read-only: ${dest ?? fe.path ?? ''}`)
  }
  if (fe.code === 'ENOSPC') {
    throw new CliError(`no space left on device writing to: ${dest ?? fe.path ?? ''}`)
  }
  if (fe.code === 'ELOOP') {
    throw new CliError(`too many levels of symbolic links resolving: ${dest ?? fe.path ?? ''}`)
  }
  if (fe.code === 'ENAMETOOLONG') {
    throw new CliError(`path is too long: ${dest ?? fe.path ?? ''}`)
  }
  if (fe.code === 'EMFILE' || fe.code === 'ENFILE') {
    throw new CliError(`too many open files; close other processes or raise the file-descriptor limit and retry`)
  }
  if (fe.code === 'ETXTBSY') {
    throw new CliError(`file is in use by a running process: ${dest ?? fe.path ?? ''}`)
  }
  if (fe.code === 'EDQUOT') {
    throw new CliError(`disk quota exceeded writing to: ${dest ?? fe.path ?? ''}`)
  }
  throw e
}

const WIN_RESERVED = new Set([
  'CON','PRN','AUX','NUL',
  'COM0','COM1','COM2','COM3','COM4','COM5','COM6','COM7','COM8','COM9',
  'LPT0','LPT1','LPT2','LPT3','LPT4','LPT5','LPT6','LPT7','LPT8','LPT9',
  'CONIN$','CONOUT$',
])

/** A FIFO or socket target is refused before the command reads it: a read with no writer on the other end blocks forever. A missing file passes through to the read, which reports it. */
function refuseSpecialTarget(file: string): void {
  const st = fs.statSync(file, { throwIfNoEntry: false })
  if (st !== undefined && (st.isFIFO() || st.isSocket())) {
    throw new CliError(`target file ${echoedValue(file)} is a special file (FIFO or socket) — only regular files are supported`)
  }
}

function validateWritablePath(dest: string, label: string): void {
  if (!dest || !dest.trim()) {
    throw new CliError(`${label} path cannot be empty`)
  }
  if (dest.includes('\0')) {
    throw new CliError(`${label} path contains a null byte`)
  }
  if (isWindows()) {
    const base = path.basename(dest)
    const stem = base.replace(/\.[^.]*$/, '').toUpperCase()
    if (WIN_RESERVED.has(stem)) {
      throw new CliError(`${label} ${echoedValue(base)} is a reserved Windows device name`)
    }
    if (base.endsWith('.') || base.endsWith(' ')) {
      throw new CliError(`${label} filename ${echoedValue(base)} ends with ${echoedValue(base.slice(-1))} — Windows NTFS silently strips trailing dots and spaces, which would clobber a different file`)
    }
  }
}

function parseMaxStdinMB(): number {
  const raw = process.env['TOKEN_GOAT_MAX_STDIN_MB'] ?? '512'
  const maxMB = parseInt(raw, 10)
  if (!Number.isFinite(maxMB) || maxMB <= 0) {
    throw new CliError(`TOKEN_GOAT_MAX_STDIN_MB must be a positive integer; got ${echoedValue(raw)}`)
  }
  return maxMB
}

function readFileBoundedRaw(filePath: string, label: string, allowStdIn = false): Buffer {
  if (!filePath || !filePath.trim()) {
    throw new CliError(`${label} path cannot be empty`)
  }
  if (filePath.includes('\0')) {
    throw new CliError(`${label} path contains a null byte`)
  }
  // Every --from flag lands here and its text reaches a note, a file or a diff, so a denied path is refused.
  assertReadAllowed(filePath)
  if (!allowStdIn && !isWindows() && /^\/dev\/(stdin|fd\/0)$|^\/proc\/self\/fd\/0$/.test(filePath) && process.stdin.isTTY) {
    const altLabel = label.endsWith('-from') ? label.replace('-from', '-b64') : 'a regular file path'
    throw new CliError(`${label} ${filePath} requires piped input; use ${altLabel} for interactive use`)
  }
  try {
    const st = fs.statSync(filePath)
    if (st.isFIFO() || st.isSocket()) {
      throw new CliError(`${label} ${echoedValue(filePath)} is a special file (FIFO or socket) — only regular files are supported`)
    }
    const maxBytes = parseMaxStdinMB() * 1024 * 1024
    if (st.size > maxBytes) {
      throw new CliError(`${label} ${echoedValue(filePath)} exceeds size limit (${Math.round(st.size / 1024 / 1024)} MB); set TOKEN_GOAT_MAX_STDIN_MB to override`)
    }
    return fs.readFileSync(filePath)
  } catch (e) {
    if (e instanceof CliError) throw e
    mapFsError(e, filePath, undefined, label)
  }
}

/** A --content-from, --old-from or --new-from file saved with a UTF-8 byte order mark: the mark is the file's, not part of the text to splice. */
function readFromFile(filePath: string, label: string): Buffer {
  const buf = readFileBoundedRaw(filePath, label)
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf
}

function decodeBase64Buffer(payload: string, label: string): Buffer {
  const normalized = payload.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (payload !== '' && normalized === '') {
    throw new CliError(`${label} payload contains only whitespace — likely a shell expansion error; pass an empty string explicitly for a zero-byte file`)
  }
  const maxBytes = parseMaxStdinMB() * 1024 * 1024
  const decodedSize = Math.floor((normalized.replace(/=+$/, '').length * 3) / 4)
  if (decodedSize > maxBytes) {
    throw new CliError(`${label} payload would decode to ${Math.round(decodedSize / 1024 / 1024)} MB which exceeds size limit; set TOKEN_GOAT_MAX_STDIN_MB to override`)
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new CliError(`${label} payload contains non-base64 characters — check for shell expansion of $VAR or backticks`)
  }
  if (normalized.replace(/=+$/, '').length % 4 === 1) {
    throw new CliError(`${label} payload length is invalid (trailing single base64 character cannot decode to any bytes — payload is likely truncated)`)
  }
  return Buffer.from(normalized, 'base64')
}

/** The one indexed declaration `name` names in `resolvedPath`, or a CliError listing the qualified names that pick each declaration of an ambiguous name, spelled for `flag` (the option the name came in on), or the closest names the file does have. */
function requireSymbolMatch(resolvedPath: string, file: string, name: string, flag: '--anchor' | '--symbol'): SymbolEntry {
  const match = resolveSymbolMatch(resolvedPath, name)
  if (match.kind === 'ok') return match.entry
  if (match.kind === 'ambiguous') {
    const retry = (qualified: string): string => (flag === '--anchor' ? `--anchor ${quotedArg(`${file}::${qualified}`)}` : `--symbol ${quotedArg(qualified)}`)
    throw new CliError([
      `Ambiguous symbol ${echoedValue(match.symbol)} in ${echoedValue(file)}: ${countNoun(match.candidates.length, 'declaration')} match, and a note binds to one. Retry with its qualified name:`,
      // A container's name is stored file text and can be a credential: a candidate whose qualified name the redactor would rewrite is listed redacted with its line and no retry command, since a command naming a placeholder resolves to nothing.
      ...match.candidates.map((c) => {
        const label = displaySafeText(c.qualifiedName)
        const redacted = redactReadText(label)
        return redacted === label ? `  - ${label} (line ${c.entry.lineStart})  ->  ${displaySafeText(retry(c.qualifiedName))}` : `  - ${redacted} (line ${c.entry.lineStart})`
      }),
    ])
  }
  const messages = [`No symbol named ${echoedValue(name)} is indexed in ${echoedValue(file)}`]
  const allNames = symbolNamesInFile(resolvedPath)
  const available = rankSimilarNames(allNames, name)
  if (available.length > 0) messages.push(...didYouMeanLines(available))
  else if (allNames.length > 0) messages.push(`Try: token-goat outline ${quotedArg(file)}`)
  throw new CliError(messages)
}

/** Resolve a `file::symbol` spec to the anchor a project note records: the file relative to the project root with forward slashes, so the note file reads the same on every platform, and the hash of the symbol's indexed body. */
export function resolveNoteAnchor(spec: string, root: string, base: string = process.cwd()): NoteAnchor {
  const sep = findSpecSeparator(spec)
  const file = sep > 0 ? spec.slice(0, sep) : ''
  const symbol = sep > 0 ? spec.slice(sep + 2) : ''
  if (file === '' || symbol === '') throw new CliError(`--anchor takes file::symbol, got ${echoedValue(spec)}`)
  const resolvedPath = resolveIndexPath(file, base)
  if (!fs.existsSync(resolvedPath)) throw fileNotFoundError(resolvedPath)
  // A note belongs to one project, and session start resolves its anchor against that project's root.
  if (!isInsideRoot(resolvedPath, root)) throw new CliError(`--anchor must name a file inside this project (${root}), got ${echoedValue(file)}`)
  healStaleIndex(resolvedPath)
  const match = requireSymbolMatch(resolvedPath, file, symbol, '--anchor')
  let rel = path.relative(root, resolvedPath)
  // The root is canonical and the cwd-resolved path may not be (a macOS temp dir is /var through a link to /private/var); isInsideRoot already followed the links, so the real paths agree.
  if (rel.startsWith('..') || path.isAbsolute(rel)) rel = path.relative(fs.realpathSync(root), fs.realpathSync(resolvedPath))
  const anchor: NoteAnchor = { file: rel.split(path.sep).join('/'), symbol, sha: fingerprintContent(match.body) }
  const stamp = getFileEntry(resolvedPath)?.parserSha ?? ''
  if (stamp !== '') anchor.stamp = stamp
  if (anchorLine(anchor) === null) throw new CliError(`Cannot anchor to ${echoedValue(spec)}: the symbol name holds a character the notes file cannot store (':', '@' or whitespace)`)
  return anchor
}

// A `file::symbol` reference written into a note's own text: a path with an extension, then a dotted identifier that stops short of a sentence's closing period.
const NOTE_SYMBOL_REF_RE = /([\w./-]+\.[A-Za-z0-9]+)::([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g
const NOTE_SYMBOL_REF_TRIES = 3

/** The anchor for the first `file::symbol` in a note's text that names an indexed symbol in this project, resolved against the project root; null when none does. Never throws: a note whose text merely mentions code is still set, unanchored. */
export function autoNoteAnchor(value: string, root: string): NoteAnchor | null {
  let tries = 0
  for (const m of value.matchAll(NOTE_SYMBOL_REF_RE)) {
    if (++tries > NOTE_SYMBOL_REF_TRIES) break
    try {
      return resolveNoteAnchor(`${m[1]}::${m[2]}`, root, root)
    } catch {
      // Not an indexed symbol in this project; try the next reference.
    }
  }
  return null
}

export function cmdNoteAdd(file: string, opts: { symbol?: string; contentFrom?: string; contentB64?: string }): void {
  if (!file || !file.trim()) {
    throw new CliError('file path cannot be empty')
  }

  const usingFrom = opts.contentFrom !== undefined
  const usingB64 = opts.contentB64 !== undefined
  if (usingFrom && usingB64) {
    throw new CliError('cannot mix --content-from with --content-b64')
  }
  if (!usingFrom && !usingB64) {
    throw new CliError('must provide either --content-from or --content-b64')
  }
  const contentBytes = usingFrom
    ? readFromFile(opts.contentFrom!, '--content-from')
    : decodeBase64Buffer(opts.contentB64!, '--content-b64')
  if (contentBytes.length === 0) {
    throw new CliError('note content cannot be empty')
  }
  if (Buffer.compare(Buffer.from(contentBytes.toString('utf8'), 'utf8'), contentBytes) !== 0) {
    throw new CliError('note content must be valid UTF-8 text')
  }

  const resolvedPath = resolveIndexPath(file)
  if (!fs.existsSync(resolvedPath)) {
    throw fileNotFoundError(resolvedPath)
  }
  healStaleIndex(resolvedPath)

  let symbol = WHOLE_FILE_NOTE_SYMBOL
  let fingerprint: string
  if (opts.symbol !== undefined) {
    const match = requireSymbolMatch(resolvedPath, file, opts.symbol, '--symbol')
    symbol = opts.symbol
    fingerprint = fingerprintContent(match.body)
  } else {
    fingerprint = computeFileFingerprint(resolvedPath)
  }

  upsertNote(resolvedPath, symbol, contentBytes.toString('utf8'), fingerprint)
  const target = opts.symbol !== undefined ? `${file}::${opts.symbol}` : file
  out(`Note saved: ${target} (fingerprint ${fingerprint.slice(0, 12)})`)
  recordStat('note_write')
}

/** Whether `dest` is an existing file with at least one byte; a missing or unreadable target holds no text. */
function holdsText(dest: string): boolean {
  try { return fs.statSync(dest).size > 0 } catch { return false }
}

export function cmdWriteFile(dest: string, opts: { from?: string; b64?: string }): Promise<void> | void {
  validateWritablePath(dest, 'destination')
  if (opts.from !== undefined && opts.b64 !== undefined) {
    throw new CliError('cannot use --from and --b64 together')
  }
  if (opts.from !== undefined) {
    const buf = readFileBoundedRaw(opts.from, '--from')
    try {
      atomicWriteBuffer(dest, buf)
    } catch (e) {
      mapFsError(e, opts.from, dest)
    }
    enqueueDirtyPathSafe(dest)
    return
  }
  if (opts.b64 !== undefined) {
    const buf = decodeBase64Buffer(opts.b64, '--b64')
    try {
      atomicWriteBuffer(dest, buf)
    } catch (e) {
      mapFsError(e, undefined, dest)
    }
    enqueueDirtyPathSafe(dest)
    return
  }
  if (process.stdin.isTTY) {
    throw new CliError('provide content via --from <file>, --b64 <payload>, or piped to stdin')
  }
  return new Promise<void>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    const maxBytes = parseMaxStdinMB() * 1024 * 1024

    const onData = (chunk: Buffer): void => {
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
        process.stdin.pause()
        process.stdin.removeListener('data', onData)
        process.stdin.removeListener('end', onEnd)
        process.stdin.removeListener('error', onError)
        reject(new CliError(`piped stdin exceeds size limit (${Math.round(totalBytes / 1024 / 1024)} MB); set TOKEN_GOAT_MAX_STDIN_MB to override`))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = (): void => {
      if (totalBytes === 0 && holdsText(dest)) {
        reject(new CliError(`stdin gave no bytes and ${echoedValue(dest)} already holds text, so it was left as it is; to empty it on purpose run: token-goat write-file ${quotedArg(dest)} --b64 ""`))
        return
      }
      try { atomicWriteBuffer(dest, Buffer.concat(chunks)); enqueueDirtyPathSafe(dest); resolve() }
      catch (e) { try { mapFsError(e, undefined, dest) } catch (err) { reject(err) } }
    }
    const onError = (e: Error): void => {
      reject(new CliError(`failed reading stdin: ${e.message}`))
    }
    process.stdin.on('data', onData)
    process.stdin.on('end', onEnd)
    process.stdin.on('error', onError)
    process.stdin.resume()
  })
}

function diagnoseNearMiss(targetText: string, oldText: string): string | undefined {
  const oldWithoutTrailingNewline = oldText.replace(/\r?\n$/, '')
  if (oldWithoutTrailingNewline !== oldText && oldWithoutTrailingNewline !== '' && targetText.includes(oldWithoutTrailingNewline)) {
    return `a near-match exists that differs only by a trailing newline — --old-from/--old-b64 has a trailing newline that is not present at that point in the file; check the exact content`
  }
  const normalize = (s: string) => s.replace(/\r\n/g, '\n')
  const normalizedOld = normalize(oldText)
  const normalizedTarget = normalize(targetText)

  if (targetText !== oldText && normalizedTarget.includes(normalizedOld) && !targetText.includes(oldText)) {
    if (oldText.includes('\r\n') && !targetText.includes('\r\n')) {
      return `a near-match exists that differs only by line endings — --old-from/--old-b64 uses CRLF but the file uses LF at that location; check the exact content`
    }
    if (oldText.includes('\n') && !oldText.includes('\r\n') && targetText.includes('\r\n')) {
      return `a near-match exists that differs only by line endings — --old-from/--old-b64 uses LF but the file uses CRLF at that location; check the exact content`
    }
    return `a near-match exists that differs only by line endings (CRLF vs LF); check the exact content`
  }
  return undefined
}

function detectDominantEol(buf: Buffer): '\r\n' | '\n' {
  let crlf = 0
  let lfOnly = 0
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      if (i > 0 && buf[i - 1] === 0x0d) crlf++
      else lfOnly++
    }
  }
  return crlf > lfOnly ? '\r\n' : '\n'
}

function convertEolTo(source: Buffer, eol: '\r\n' | '\n'): Buffer {
  const CR = 0x0d
  const LF = 0x0a
  const collapsed: number[] = []
  for (let i = 0; i < source.length; i++) {
    if (source[i] === CR && source[i + 1] === LF) continue
    collapsed.push(source[i]!)
  }
  if (eol === '\n') return Buffer.from(collapsed)
  const expanded: number[] = []
  for (const b of collapsed) {
    if (b === LF) expanded.push(CR, LF)
    else expanded.push(b)
  }
  return Buffer.from(expanded)
}

function normalizeEolToMatch(source: Buffer, reference: Buffer): Buffer {
  return convertEolTo(source, detectDominantEol(reference))
}

function buildEolCollapsedView(buf: Buffer): { collapsed: Buffer; origStart: number[] } {
  const CR = 0x0d
  const LF = 0x0a
  const bytes: number[] = []
  const origStart: number[] = []
  let i = 0
  while (i < buf.length) {
    if (buf[i] === CR && buf[i + 1] === LF) {
      bytes.push(LF)
      origStart.push(i)
      i += 2
    } else {
      bytes.push(buf[i]!)
      origStart.push(i)
      i += 1
    }
  }
  origStart.push(buf.length)
  return { collapsed: Buffer.from(bytes), origStart }
}

function findEolCollapsedMatches(target: Buffer, old: Buffer): { start: number; end: number }[] {
  const { collapsed: oldCollapsed } = buildEolCollapsedView(old)
  if (oldCollapsed.length === 0) return []
  const { collapsed: targetCollapsed, origStart } = buildEolCollapsedView(target)
  const spans: { start: number; end: number }[] = []
  let cursor = 0
  while ((cursor = targetCollapsed.indexOf(oldCollapsed, cursor)) !== -1) {
    spans.push({ start: origStart[cursor]!, end: origStart[cursor + oldCollapsed.length]! })
    cursor += oldCollapsed.length
  }
  return spans
}

/** The one line ending every line break in `slice` uses, or null when it mixes the two or holds no line break. */
function uniformEol(slice: Buffer): '\r\n' | '\n' | null {
  let crlf = 0
  let lfOnly = 0
  for (let i = 0; i < slice.length; i++) {
    if (slice[i] === 0x0a) {
      if (i > 0 && slice[i - 1] === 0x0d) crlf++
      else lfOnly++
    }
  }
  if (crlf > 0 && lfOnly === 0) return '\r\n'
  if (lfOnly > 0 && crlf === 0) return '\n'
  return null
}

function localEolStyle(buf: Buffer, span: { start: number; end: number }, wholeFileFallback: Buffer): '\r\n' | '\n' {
  const slice = buf.subarray(span.start, span.end)
  let crlf = 0
  let lfOnly = 0
  for (let i = 0; i < slice.length; i++) {
    if (slice[i] === 0x0a) {
      if (i > 0 && slice[i - 1] === 0x0d) crlf++
      else lfOnly++
    }
  }
  if (crlf === 0 && lfOnly === 0) return detectDominantEol(wholeFileFallback)
  return crlf > lfOnly ? '\r\n' : '\n'
}

// Test-only seam: holds the window between a command's read and its write open until a sentinel file appears.
function holdWriteWindowForTest(): void {
  const testDelayMs = Number(process.env['TOKEN_GOAT_TEST_REPLACE_DELAY_MS'] ?? '')
  if (!Number.isFinite(testDelayMs) || testDelayMs <= 0) return
  process.stderr.write('TOKEN_GOAT_TEST_REPLACE_DELAY_READY\n')
  const until = process.env['TOKEN_GOAT_TEST_REPLACE_DELAY_UNTIL']
  const deadline = Date.now() + testDelayMs
  if (until !== undefined && until !== '') {
    while (Date.now() < deadline && !fs.existsSync(until)) sleepSync(5)
  } else {
    sleepSync(testDelayMs)
  }
}

/** The one check every command that reads a file and later writes it back makes just before the write: the file must still be the one that was read. A file that was renamed, deleted or lost its folder is refused, never written again at the old place, and a file whose time or size moved was modified concurrently. `verb` and `retry` only shape the message. */
function refuseWriteIfFileChanged(file: string, preWriteStat: fs.Stats | undefined, verb: string, retry: string): void {
  if (preWriteStat === undefined) return
  holdWriteWindowForTest()
  let preRenameStat: fs.Stats
  try {
    preRenameStat = fs.statSync(file)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new CliError(`${file} was moved or deleted while ${verb} was running, so the edit was NOT applied and no file was written. ${retry}`)
    }
    throw new CliError(`${file} could not be checked again before the write while ${verb} was running (${code ?? 'unknown error'}), so the edit was NOT applied. ${retry}`)
  }
  if (preRenameStat.mtimeMs !== preWriteStat.mtimeMs || preRenameStat.size !== preWriteStat.size) {
    throw new CliError(`${file} changed on disk while ${verb} was running -- the file was modified concurrently, so the ${verb === 'replace' ? 'replace' : 'insert'} was NOT applied. ${retry}`)
  }
}

function writeReplacedBuffer(file: string, replacedBuf: Buffer, preWriteStat: fs.Stats | undefined): boolean {
  refuseWriteIfFileChanged(file, preWriteStat, 'replace', 'Retry the replace.')
  try {
    atomicWriteBuffer(file, replacedBuf)
  } catch (e) {
    mapFsError(e, undefined, file)
  }
  return enqueueDirtyPathSafe(file) > 0
}

interface ReplaceEmit {
  file: string
  before: Buffer
  after: Buffer
  edit: ReplaceEdit
  preWriteStat: fs.Stats | undefined
  /** The success phrase after the verb, e.g. `3 occurrences in <file>`. */
  done: string
  /** Optional trailing remark appended after the receipt, e.g. that the heal path normalized line endings. */
  note?: string
  dryRun: boolean
}

// One line, written or previewed: a dry run writes and queues nothing, so it reports `index not queued`.
function emitReplace(emit: ReplaceEmit): void {
  const receipt = buildReplaceReceipt(emit.before, emit.after, emit.edit)
  if (emit.dryRun) {
    out(replaceReceiptLine('would replace', emit, receipt, 'not queued'))
    return
  }
  const queued = writeReplacedBuffer(emit.file, emit.after, emit.preWriteStat)
  out(replaceReceiptLine('replaced', emit, receipt, queued ? 'queued' : 'not queued'))
}

// Receipt for a replace write: changed lines, lines added and removed, line endings before and after.
type EolStyle = 'LF' | 'CRLF' | 'CR' | 'mixed' | 'none'

type ReindexStatus = 'queued' | 'not queued'

// Spans start at ascending offsets in the before-bytes; each is oldLength bytes and becomes newLength bytes.
interface ReplaceEdit {
  matches: readonly number[]
  oldLength: number
  newLength: number
}

interface ReplaceReceipt {
  // 1-based line numbers in the after-bytes that hold replaced text, ascending.
  changedLines: number[]
  linesAdded: number
  linesRemoved: number
  // 1-based before-bytes lines a pure deletion removed text from, ascending; empty for any other edit.
  deletedAt: number[]
  eolBefore: EolStyle
  eolAfter: EolStyle
}

// At most this many changed line numbers are printed; the rest collapse to `+N more`.
const RECEIPT_LINE_LIMIT = 20

function eolStyleOf(buf: Buffer): EolStyle {
  let crlf = 0
  let lf = 0
  let cr = 0
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      if (i > 0 && buf[i - 1] === 0x0d) crlf++
      else lf++
    } else if (buf[i] === 0x0d && buf[i + 1] !== 0x0a) cr++
  }
  const kinds = [crlf, lf, cr].filter((n) => n > 0).length
  if (kinds === 0) return 'none'
  if (kinds > 1) return 'mixed'
  if (crlf > 0) return 'CRLF'
  return lf > 0 ? 'LF' : 'CR'
}

// A line ends at LF, CRLF or a lone CR: the same breaks textLineStarts counts for the indexer.
function newlineOffsets(buf: Buffer): number[] {
  const offsets: number[] = []
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) offsets.push(i)
    else if (buf[i] === 0x0d && buf[i + 1] !== 0x0a) offsets.push(i)
  }
  return offsets
}

// 1-based line holding byte `pos`: one plus the newlines that end before it.
function lineAt(newlines: readonly number[], pos: number): number {
  let lo = 0
  let hi = newlines.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (newlines[mid]! < pos) lo = mid + 1
    else hi = mid
  }
  return lo + 1
}

function addLinesTouched(newlines: readonly number[], start: number, end: number, into: Set<number>): void {
  const last = Math.max(start, end - 1)
  for (let line = lineAt(newlines, start); line <= lineAt(newlines, last); line++) into.add(line)
}

// Pure over the before and after bytes, so `--dry-run` and a real write print the same receipt.
function buildReplaceReceipt(before: Buffer, after: Buffer, edit: ReplaceEdit): ReplaceReceipt {
  const oldNewlines = newlineOffsets(before)
  const newNewlines = newlineOffsets(after)
  const removed = new Set<number>()
  const added = new Set<number>()
  const deleted = new Set<number>()
  // Bytes after an earlier replacement sit shifted by the length difference of each one before them.
  let shift = 0
  for (const start of edit.matches) {
    addLinesTouched(oldNewlines, start, start + edit.oldLength, removed)
    const newStart = start + shift
    // A pure deletion adds no text: no line changed, and the removed line is recorded instead.
    if (edit.newLength === 0) deleted.add(lineAt(oldNewlines, start))
    else addLinesTouched(newNewlines, newStart, newStart + edit.newLength, added)
    shift += edit.newLength - edit.oldLength
  }
  return {
    changedLines: [...added].sort((a, b) => a - b),
    linesAdded: added.size,
    linesRemoved: removed.size,
    deletedAt: [...deleted].sort((a, b) => a - b),
    eolBefore: eolStyleOf(before),
    eolAfter: eolStyleOf(after),
  }
}

// The one receipt line: `<verb> <done> at line N (+A -R lines, B bytes), line endings kept (CRLF), index queued`. A pure deletion names the line the text was removed from; B is the size of the file after the edit.
function replaceReceiptLine(verb: string, emit: ReplaceEmit, receipt: ReplaceReceipt, reindex: ReindexStatus): string {
  const listed = receipt.changedLines.length === 0 ? receipt.deletedAt : receipt.changedLines
  const shown = listed.slice(0, RECEIPT_LINE_LIMIT).map(String)
  const hidden = listed.length - shown.length
  if (hidden > 0) shown.push(`+${hidden} more`)
  const noun = listed.length === 1 ? 'line' : 'lines'
  const eol = receipt.eolBefore === receipt.eolAfter
    ? `kept (${receipt.eolAfter})`
    : `${receipt.eolBefore} -> ${receipt.eolAfter}`
  const note = emit.note === undefined ? '' : ` ${emit.note}`
  return `${verb} ${emit.done} at ${noun} ${shown.join(', ')} (+${receipt.linesAdded} -${receipt.linesRemoved} lines, ${emit.after.length} bytes), line endings ${eol}, index ${reindex}${note}`
}

const MAX_CLOSEST_MATCH_COMPARISONS = 2_000_000

function findClosestLineWindow(targetText: string, oldText: string, shownText: string = targetText): { lineStart: number; region: string } | undefined {
  const targetLines = sourceLines(targetText)
  // The window is found on the real text and shown from `shownText`, the same lines with their values hidden; a line count that moved shows nothing.
  const shownLines = sourceLines(shownText)
  if (shownLines.length !== targetLines.length) return undefined
  const oldLines = sourceLines(oldText)
  const windowSize = oldLines.length
  if (windowSize === 0 || windowSize > targetLines.length) return undefined
  if ((targetLines.length - windowSize + 1) * windowSize > MAX_CLOSEST_MATCH_COMPARISONS) return undefined

  let bestIdx = -1
  let bestScore = 0
  for (let i = 0; i <= targetLines.length - windowSize; i++) {
    let score = 0
    for (let j = 0; j < windowSize; j++) {
      if (targetLines[i + j] === oldLines[j]) score++
    }
    if (score > bestScore) {
      bestScore = score
      bestIdx = i
    }
  }
  if (bestIdx === -1) return undefined
  return { lineStart: bestIdx + 1, region: shownLines.slice(bestIdx, bestIdx + windowSize).join('\n') }
}

export function cmdReplace(file: string, opts: { oldFrom?: string; newFrom?: string; oldB64?: string; newB64?: string; all?: boolean; normalizeNewlines?: boolean; dryRun?: boolean }): void {
  // Refused before any read: the not-found diff and the heading listing both print the file's own text.
  assertReadAllowed(file)
  validateWritablePath(file, 'target file')
  refuseSpecialTarget(file)

  // Stat before the read so the stale-write check also covers a write landing between the two.
  let preWriteStat: fs.Stats | undefined
  try {
    preWriteStat = fs.statSync(file)
  } catch {
    // If the file vanished
  }
  const targetBuf = readFileBoundedRaw(file, 'target file', true)
  const usingFrom = opts.oldFrom !== undefined || opts.newFrom !== undefined
  const usingB64 = opts.oldB64 !== undefined || opts.newB64 !== undefined

  if (usingFrom && usingB64) {
    throw new CliError('cannot mix --old-from/--new-from with --old-b64/--new-b64')
  }
  if (!usingFrom && !usingB64) {
    throw new CliError('must provide either --old-from/--new-from or --old-b64/--new-b64')
  }
  if (usingFrom) {
    if (opts.oldFrom === undefined || opts.newFrom === undefined) {
      throw new CliError('must pass both --old-from and --new-from together')
    }
  } else {
    if (opts.oldB64 === undefined || opts.newB64 === undefined) {
      throw new CliError('must pass both --old-b64 and --new-b64 together')
    }
  }

  const oldBytes = usingFrom
    ? readFromFile(opts.oldFrom!, '--old-from')
    : decodeBase64Buffer(opts.oldB64!, '--old-b64')
  const newBytes = usingFrom
    ? readFromFile(opts.newFrom!, '--new-from')
    : decodeBase64Buffer(opts.newB64!, '--new-b64')

  const normalizedOldBytes = opts.normalizeNewlines === true ? normalizeEolToMatch(oldBytes, targetBuf) : oldBytes
  const normalizedNewBytes = opts.normalizeNewlines === true ? normalizeEolToMatch(newBytes, targetBuf) : newBytes

  if (normalizedOldBytes.length === 0) {
    throw new CliError('old string cannot be empty')
  }

  const matches: number[] = []
  let cursor = 0
  while ((cursor = targetBuf.indexOf(normalizedOldBytes, cursor)) !== -1) {
    matches.push(cursor)
    cursor += normalizedOldBytes.length
  }
  const occurrences = matches.length

  if (occurrences === 0) {
    const eolMatches = findEolCollapsedMatches(targetBuf, normalizedOldBytes)
    if (eolMatches.length === 1) {
      const span = eolMatches[0]!
      const healedNewBytes = convertEolTo(normalizedNewBytes, localEolStyle(targetBuf, span, targetBuf))
      const healedBuf = Buffer.concat([targetBuf.subarray(0, span.start), healedNewBytes, targetBuf.subarray(span.end)])
      emitReplace({
        file,
        before: targetBuf,
        after: healedBuf,
        edit: { matches: [span.start], oldLength: span.end - span.start, newLength: healedNewBytes.length },
        preWriteStat,
        done: `1 occurrence in ${file}`,
        note: '(line-ending normalized to match the file at that location)',
        dryRun: opts.dryRun === true,
      })
      return
    }
    if (eolMatches.length > 1) {
      // The flag is offered only when it would match: every near match is wholly one line ending and that ending is the file's dominant one, which is what --normalize-newlines converts the old text to.
      const endings = new Set(eolMatches.map((span) => uniformEol(targetBuf.subarray(span.start, span.end))))
      const shared = endings.size === 1 ? [...endings][0] : undefined
      let hint = ''
      if (opts.normalizeNewlines !== true && shared !== undefined && shared !== null && shared === detectDominantEol(targetBuf)) {
        const source = usingFrom ? ['--old-from', quotedArg(opts.oldFrom!), '--new-from', quotedArg(opts.newFrom!)] : ['--old-b64', quotedArg(opts.oldB64!), '--new-b64', quotedArg(opts.newB64!)]
        const command = ['token-goat', 'replace', quotedArg(file), ...source, '--normalize-newlines', '--all'].join(' ')
        hint = `; to replace all of them, with the old and new text's line endings converted to the file's, run: ${command}`
      }
      throw new CliError(
        `old string not found in ${file} — ${eolMatches.length} near-matches exist that differ only by line endings; provide a more specific match${hint}`,
      )
    }
    const nearMiss = diagnoseNearMiss(targetBuf.toString('utf8'), normalizedOldBytes.toString('utf8'))
    if (nearMiss !== undefined) {
      throw new CliError(`old string not found in ${file} — ${nearMiss}`)
    }
    const targetText = targetBuf.toString('utf8')
    // An env file is masked whole first: a value continued from an earlier line is not seen from a window alone.
    const closest = findClosestLineWindow(targetText, normalizedOldBytes.toString('utf8'), redactIfDotenv(file, targetText))
    if (closest !== undefined) {
      // The region is the file's own text: masked as a read masks it, then fenced as untrusted file text.
      const diff = fenceFileText(buildLineDiff(redactOrWithhold(closest.region, true), normalizedOldBytes.toString('utf8'), file))
      throw new CliError(
        `old string not found in ${file} — closest match at line ${closest.lineStart} (showing: what's actually there vs. what --old-from/--old-b64 searched for):\n${diff}`,
      )
    }
    throw new CliError(`old string not found in ${file}`)
  }
  if (occurrences > 1 && !opts.all) {
    throw new CliError(`old string appears ${occurrences} times in ${file} — pass --all to replace every occurrence, or provide a more specific match`)
  }

  const parts: Buffer[] = []
  let prevEnd = 0
  for (const pos of matches) {
    parts.push(targetBuf.subarray(prevEnd, pos))
    parts.push(normalizedNewBytes)
    prevEnd = pos + normalizedOldBytes.length
  }
  parts.push(targetBuf.subarray(prevEnd))
  const replacedBuf = Buffer.concat(parts)

  emitReplace({
    file,
    before: targetBuf,
    after: replacedBuf,
    edit: { matches, oldLength: normalizedOldBytes.length, newLength: normalizedNewBytes.length },
    preWriteStat,
    done: `${occurrences} occurrence${occurrences === 1 ? '' : 's'} in ${file}`,
    dryRun: opts.dryRun === true,
  })
}

export function cmdInsertSection(file: string, opts: { after: string; contentFrom?: string; contentB64?: string }): void {
  // Refused before any read: the not-found diff and the heading listing both print the file's own text.
  assertReadAllowed(file)
  validateWritablePath(file, 'target file')
  refuseSpecialTarget(file)

  const usingFrom = opts.contentFrom !== undefined
  const usingB64 = opts.contentB64 !== undefined
  if (usingFrom && usingB64) {
    throw new CliError('cannot mix --content-from with --content-b64')
  }
  if (!usingFrom && !usingB64) {
    throw new CliError('must provide either --content-from or --content-b64')
  }
  const contentBytes = usingFrom
    ? readFromFile(opts.contentFrom!, '--content-from')
    : decodeBase64Buffer(opts.contentB64!, '--content-b64')
  if (contentBytes.length === 0) {
    throw new CliError('content to insert cannot be empty')
  }
  if (Buffer.compare(Buffer.from(contentBytes.toString('utf8'), 'utf8'), contentBytes) !== 0) {
    throw new CliError(`${usingFrom ? quotedArg(opts.contentFrom!) : '--content-b64'} is not valid UTF-8 text: insert-section would rewrite its invalid bytes`)
  }

  let preWriteStat: fs.Stats | undefined
  try {
    preWriteStat = fs.statSync(file)
  } catch {
    // If the file vanished
  }

  const result = readSection(file, opts.after, undefined, false)
  if (result === null) {
    const allHeadings = listSections(file)
    const messages = [`Section ${quotedArg(opts.after)} not found in ${quotedArg(file)}`]
    const available = filterSimilarHeadings(allHeadings, opts.after)
    if (available.length > 0) messages.push(...didYouMeanLines(available))
    else if (allHeadings.length > 0) messages.push(`Try: token-goat outline ${quotedArg(file)}`)
    throw new CliError(messages)
  }

  if (result.occurrences !== undefined) {
    const lines = [
      `Ambiguous heading ${quotedArg(opts.after)} in ${quotedArg(file)}: ${countNoun(result.occurrences.length, 'heading')} match. ` +
        `Retry with one of the qualified forms below to pick one:`,
    ]
    for (const [i, line] of result.occurrences.slice(0, AMBIGUOUS_HEADING_LIMIT).entries()) {
      lines.push(`  - line ${line}  ->  --after ${quotedArg(`${opts.after}#${i + 1}`)}`)
    }
    if (result.occurrences.length > AMBIGUOUS_HEADING_LIMIT) {
      lines.push(`  (${result.occurrences.length - AMBIGUOUS_HEADING_LIMIT} more not shown)`)
    }
    throw new CliError(lines)
  }

  let rawBytes: Buffer
  try {
    rawBytes = fs.readFileSync(file)
  } catch (e) {
    mapFsError(e, undefined, file)
  }
  const sourceEncoding = detectSourceEncoding(rawBytes)
  const rawText = decodeSource(rawBytes)
  if (!encodeSource(rawText, sourceEncoding).equals(rawBytes)) {
    throw new CliError(`${quotedArg(file)} is not valid UTF-8 text: insert-section would rewrite its invalid bytes`)
  }

  const insertAt = result.lineEnd
  // Splice into the original text at the end of line `insertAt` so every untouched line keeps its own terminator; only the inserted lines take the local EOL. Line breaks are found in the text the index numbered (a lone CR read as a break), so `insertAt` lands on the line the section reader named; `lead` carries a stray extra leading mark that text drops back to rawText offsets.
  const lineText = normalizeSourceText(rawText)
  const lead = rawText.length - lineText.length
  let offset = 0
  for (let seen = 0; seen < insertAt; seen++) {
    const nl = lineText.indexOf('\n', offset)
    if (nl < 0) {
      offset = lineText.length
      break
    }
    offset = nl + 1
  }
  const prevLineStart = offset > 0 ? lineText.lastIndexOf('\n', offset - 2) + 1 : 0
  const prevLineRaw = rawText.slice(prevLineStart + lead, offset + lead)
  const prevLine = Buffer.from(prevLineRaw, 'utf8')
  // A lone-CR file ends its lines with a bare CR, which the LF-and-CRLF count cannot name, so the splice takes CR too and the file is never turned into LF.
  const loneCr = prevLineRaw.endsWith('\r') || (!rawText.includes('\n') && rawText.includes('\r'))
  const eol = loneCr ? '\r' : localEolStyle(prevLine, { start: 0, end: prevLine.length }, Buffer.from(rawText, 'utf8'))

  const insertedLines = contentBytes.toString('utf8').replace(/\r\n?/g, '\n').split('\n')
  if (insertedLines.length > 0 && insertedLines[insertedLines.length - 1] === '') insertedLines.pop()

  const insertedText = insertedLines.join(eol)
  // A final line with no terminator gets one before the insert and none after, so the file still ends the way it did.
  const endsUnterminated = offset > 0 && lineText[offset - 1] !== '\n'
  // An inserted heading right under the section's last line of text read `second\n## New`: a blank line keeps the new section apart from the body it follows, as every other heading in the file is.
  const blankBefore = /^ {0,3}#{1,6}(?:[ \t]|$)/.test(insertedLines[0] ?? '') && prevLineRaw.trim() !== '' ? eol : ''
  // The line after a section is the next heading whenever it holds text, and the section's own blank line before it stays above the insert (or, when it holds only spaces, counts as the section's last line), so inserted text ending on a text line sat directly on that heading: `new\n## Lesson 2`, or a paragraph a setext underline turned into a heading.
  const nextLineEnd = lineText.indexOf('\n', offset)
  const nextLine = lineText.slice(offset, nextLineEnd < 0 ? lineText.length : nextLineEnd)
  const blankAfter = nextLine.trim() !== '' && (insertedLines[insertedLines.length - 1] ?? '').trim() !== '' ? eol : ''
  const mergedText = rawText.slice(0, offset + lead) + (endsUnterminated ? eol + blankBefore + insertedText : blankBefore + insertedText + eol + blankAfter) + rawText.slice(offset + lead)

  refuseWriteIfFileChanged(file, preWriteStat, 'insert-section', 'Retry.')

  try {
    atomicWriteBuffer(file, encodeSource(mergedText, sourceEncoding))
  } catch (e) {
    mapFsError(e, undefined, file)
  }
  enqueueDirtyPathSafe(file)
  const redirectNote = result.redirectedFrom !== undefined ? ` (redirected from: ${echoedValue(result.redirectedFrom)})` : ''
  out(`inserted after ${echoedValue(result.heading)}${redirectNote} in ${file}`)
}
