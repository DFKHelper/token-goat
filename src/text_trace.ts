import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'node:url'
import { ALL_SYMBOLS_IN_FILE_LIMIT, enclosingSymbol } from './graph_commands.js'
import { indexedFileList } from './indexed_file_names.js'
import { querySymbols } from './index_reader.js'
import { displaySafeText, normalizeDarwinSystemAlias, resolveIndexPath, displaySafeJson } from './paths.js'
import { redactReadJson, redactReadText } from './fence_cap.js'
import { canonicalize } from './project.js'
import { resolveBody, warnIfFilesStale } from './read_commands.js'
import { formatSymbolLocation } from './indexed_source.js'
import { DEPENDENCY_DIR_PATTERN } from './path_containment.js'
import { countNoun, decodeSource, foldPath, requireNonNegativeStrictInt } from './util.js'
import { filteredSubject } from './filter_notice.js'
import { assertReadAllowed, ReadDeniedError } from './read_deny.js'
import { echoedValue } from './hint_suggestion_guard.js'

interface TraceFrame {
  file: string
  lineNo: number
  func: string
  context?: string
}

interface TraceBlock {
  frames: TraceFrame[]
  exception: string
  // Set when frames[0] is the throw site (Node, Rust, JVM, .NET); Python lists the innermost frame last.
  innermostFirst?: boolean
}

interface TraceParseResult {
  block: TraceBlock | null
  nextIndex: number
}

function readInput(src: string | undefined): string {
  if (src !== undefined) {
    assertReadAllowed(src)
    return decodeSource(fs.readFileSync(src))
  }
  return decodeSource(fs.readFileSync(0))
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/)
}

function parsePythonBlock(lines: string[], start: number): TraceParseResult | null {
  if (!/^Traceback \(most recent call last\):/.test(lines[start] ?? '')) return null
  let i = start + 1
  const frames: TraceFrame[] = []
  let block: TraceBlock | null = null
  while (i < lines.length) {
    const fl = lines[i] ?? ''
    const fm = /^\s{2}File "([^"]+)", line (\d+)(?:, in (\S+))?/.exec(fl)
    if (fm !== null) {
      i++
      const peek = lines[i]?.trim()
      const hasContext = peek !== undefined && /^\s/.test(lines[i] ?? '') && !peek.startsWith('File ') && !peek.startsWith('Traceback')
      if (hasContext) i++
      frames.push({ file: fm[1] ?? '', lineNo: Number.parseInt(fm[2] ?? '0', 10), func: fm[3] ?? '', context: hasContext ? (peek ?? '') : '' })
      continue
    }
    if (/^Traceback \(most recent call last\):/.test(fl)) {
      break
    }
    if (!/^\s/.test(fl) && fl.trim() !== '') {
      block = { frames, exception: fl.trim() }
      i++
      break
    }
    i++
  }
  if (frames.length > 0 && block === null) {
    block = { frames, exception: '' }
  }
  return { block, nextIndex: i }
}

const NODE_FRAME_WITH_FUNC_RE = /^\s+at\s+(.+?)\s+\(([^)]+)\)\s*$/
const NODE_FRAME_ANON_RE = /^\s+at\s+([^\s()][^()]*)\s*$/
const NODE_LOC_RE = /^(.*):(\d+):(\d+)$/

function parseNodeFrameLine(line: string): TraceFrame | null {
  const withFunc = NODE_FRAME_WITH_FUNC_RE.exec(line)
  if (withFunc !== null) {
    const loc = NODE_LOC_RE.exec(withFunc[2] ?? '')
    if (loc === null) return null
    return { file: loc[1] ?? '', lineNo: Number.parseInt(loc[2] ?? '0', 10), func: withFunc[1] ?? '' }
  }
  const anon = NODE_FRAME_ANON_RE.exec(line)
  if (anon !== null) {
    const loc = NODE_LOC_RE.exec((anon[1] ?? '').trim())
    if (loc === null) return null
    return { file: loc[1] ?? '', lineNo: Number.parseInt(loc[2] ?? '0', 10), func: '' }
  }
  return null
}

// A frame line with no location (`at Array.map (<anonymous>)`) is skipped; it does not end the block.
const FRAME_SHAPE_RE = /^\s+at\s/

// An error name like `AssertionError [ERR_ASSERTION]:` may stand above a multi-line message before its stack.
const NODE_ERROR_NAME_RE = /^[A-Za-z_$][\w$.]*(?: \[[\w-]+\])?:/
const NODE_MESSAGE_LOOKAHEAD = 20

// The location line Node prints above an uncaught error (`file:///C:/app/a.mjs:1`, `C:\app\a.js:1`, `node:internal/x:1210`) names a place, not the exception.
const NODE_LOCATION_LINE_RE = /^(?:file:|node:|[A-Za-z]:[\\/]|\/).*:\d+$/

// A line naming an error or exception type, which may replace a header that names neither while no frame is held.
const NODE_THROWABLE_NAME_RE = /^(?=[A-Za-z_$])[\w$.]*(?:Error|Exception)(?: \[[\w-]+\])?:/

function parseNodeBlock(lines: string[], start: number): TraceParseResult | null {
  let header = (lines[start] ?? '').trim()
  if (header === '' || FRAME_SHAPE_RE.test(lines[start] ?? '') || NODE_LOCATION_LINE_RE.test(header)) return null
  const frames: TraceFrame[] = []
  let i = start + 1
  const messageLimit = NODE_ERROR_NAME_RE.test(header) ? start + 1 + NODE_MESSAGE_LOOKAHEAD : start + 1
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const f = parseNodeFrameLine(line)
    if (f !== null) frames.push(f)
    else if (!FRAME_SHAPE_RE.test(line)) {
      if (frames.length > 0 || i >= messageLimit) break
      if (!NODE_THROWABLE_NAME_RE.test(header) && NODE_THROWABLE_NAME_RE.test(line.trim())) header = line.trim()
    }
    i++
  }
  if (frames.length === 0) return null
  return { block: { frames, exception: header, innermostFirst: true }, nextIndex: i }
}

const RUST_PANIC_HEADER_RE = /^thread '[^']*'(?: \(\d+\))? panicked at (?:'.*', )?([^\r\n]+):(\d+):(\d+):?\s*$/
const RUST_BACKTRACE_NOTE_RE = /^note: run with `RUST_BACKTRACE=1`/
const RUST_BACKTRACE_NUM_RE = /^\s*\d+:\s+(.+)$/
const RUST_BACKTRACE_AT_RE = /^\s+at\s+(.+):(\d+):(\d+)\s*$/

function parseRustBlock(lines: string[], start: number): TraceParseResult | null {
  const header = lines[start] ?? ''
  const hm = RUST_PANIC_HEADER_RE.exec(header)
  if (hm === null) return null
  const panicFrame: TraceFrame = { file: hm[1] ?? '', lineNo: Number.parseInt(hm[2] ?? '0', 10), func: '' }

  let i = start + 1
  const msgLines: string[] = []
  while (i < lines.length) {
    const l = lines[i] ?? ''
    if (l.trim() === '') { i++; break }
    if (RUST_BACKTRACE_NOTE_RE.test(l)) { i++; break }
    if (l.trim() === 'stack backtrace:') break
    // The next panic starts its own block; a message never runs into it.
    if (RUST_PANIC_HEADER_RE.test(l)) break
    msgLines.push(l.trim())
    i++
  }
  const exception = msgLines.join(' ')

  if ((lines[i] ?? '').trim() === 'stack backtrace:') {
    i++
    const frames: TraceFrame[] = []
    while (i < lines.length) {
      const numMatch = RUST_BACKTRACE_NUM_RE.exec(lines[i] ?? '')
      if (numMatch === null) break
      const atMatch = RUST_BACKTRACE_AT_RE.exec(lines[i + 1] ?? '')
      if (atMatch === null) {
        // A std frame's `at` line has no column; skip the pair rather than end the backtrace.
        i += FRAME_SHAPE_RE.test(lines[i + 1] ?? '') ? 2 : 1
        continue
      }
      frames.push({ file: atMatch[1] ?? '', lineNo: Number.parseInt(atMatch[2] ?? '0', 10), func: (numMatch[1] ?? '').trim() })
      i += 2
    }
    if (frames.length > 0) {
      return { block: { frames, exception, innermostFirst: true }, nextIndex: i }
    }
  }
  return { block: { frames: [panicFrame], exception, innermostFirst: true }, nextIndex: i }
}

// The header's `: message` is absent when the throwable's message is null (the JDK prints only the class name, e.g. `Caused by: java.lang.reflect.InvocationTargetException`); the frame's trailing `~[jar:version]` / `[na:na]` is logback packaging data, which Spring Boot enables by default.
const JVM_HEADER_RE = /^(?:Exception in thread "[^"\r\n]*" )?(?:Caused by: )?((?:[A-Za-z_$][\w$]*\.)+[A-Za-z_$][\w$]*)(?:: (.*))?$/
const JVM_FRAME_RE = /^\s+at\s+(\S+)\(([^)]*)\)(?:\s+~?\[[^\]]*\])?\s*$/
const JVM_MORE_RE = /^\s*\.\.\.\s+\d+\s+more\s*$/

function parseJvmFrameLine(line: string): TraceFrame | null {
  const m = JVM_FRAME_RE.exec(line)
  if (m === null) return null
  const func = m[1] ?? ''
  const inner = m[2] ?? ''
  if (inner === 'Native Method' || inner === 'Unknown Source') {
    return { file: inner, lineNo: 0, func }
  }
  const lm = /^(.+):(\d+)$/.exec(inner)
  if (lm === null) return null
  return { file: lm[1] ?? '', lineNo: Number.parseInt(lm[2] ?? '0', 10), func }
}

function parseJvmBlock(lines: string[], start: number): TraceParseResult | null {
  const header = lines[start] ?? ''
  if (JVM_HEADER_RE.exec(header) === null) return null
  const frames: TraceFrame[] = []
  let i = start + 1
  while (i < lines.length) {
    const l = lines[i] ?? ''
    if (JVM_MORE_RE.test(l)) { i++; break }
    const f = parseJvmFrameLine(l)
    if (f !== null) frames.push(f)
    else if (!FRAME_SHAPE_RE.test(l)) break
    i++
  }
  if (frames.length === 0) return null
  return { block: { frames, exception: header.trim(), innermostFirst: true }, nextIndex: i }
}

const DOTNET_HEADER_RE = /^(?:Unhandled exception\. )?((?:[A-Za-z_][\w]*\.)+[A-Za-z_][\w]*): (.*)$/
const DOTNET_FRAME_WITH_LOC_RE = /^\s+at\s+(.+?)\s+in\s+(.+):line\s+(\d+)\s*$/
const DOTNET_FRAME_NO_LOC_RE = /^\s+at\s+(.+)$/

function parseDotnetFrameLine(line: string): TraceFrame | null {
  const withLoc = DOTNET_FRAME_WITH_LOC_RE.exec(line)
  if (withLoc !== null) {
    return { file: withLoc[2] ?? '', lineNo: Number.parseInt(withLoc[3] ?? '0', 10), func: withLoc[1] ?? '' }
  }
  const noLoc = DOTNET_FRAME_NO_LOC_RE.exec(line)
  if (noLoc !== null) {
    return { file: '', lineNo: 0, func: (noLoc[1] ?? '').trim() }
  }
  return null
}

function parseDotnetBlock(lines: string[], start: number): TraceParseResult | null {
  const header = lines[start] ?? ''
  if (DOTNET_HEADER_RE.exec(header) === null) return null
  const frames: TraceFrame[] = []
  let i = start + 1
  while (i < lines.length) {
    const f = parseDotnetFrameLine(lines[i] ?? '')
    if (f === null) break
    frames.push(f)
    i++
  }
  if (!frames.some((f) => f.file !== '')) return null
  return { block: { frames, exception: header.trim(), innermostFirst: true }, nextIndex: i }
}

function parseTracebacks(text: string): TraceBlock[] {
  const lines = splitLines(text)
  const blocks: TraceBlock[] = []
  let i = 0
  while (i < lines.length) {
    const result =
      parsePythonBlock(lines, i) ??
      parseRustBlock(lines, i) ??
      parseJvmBlock(lines, i) ??
      parseDotnetBlock(lines, i) ??
      parseNodeBlock(lines, i)
    if (result === null) { i++; continue }
    if (result.block !== null) blocks.push(result.block)
    i = result.nextIndex
  }
  return blocks
}

export function isPathUnderRoot(normalPath: string, normalRoot: string): boolean {
  if (!normalPath.startsWith(normalRoot)) return false
  if (normalPath === normalRoot) return true
  // A root that already ends in a separator (a drive or POSIX root) is itself the boundary.
  if (normalRoot.endsWith('/') || normalRoot.endsWith('\\')) return true
  const nextChar = normalPath[normalRoot.length]
  return nextChar === '/' || nextChar === '\\'
}

// Dependency folders are third-party code even when they sit under the project root.
const DEPENDENCY_DIR_RE = new RegExp(String.raw`(?:^|[\\/])${DEPENDENCY_DIR_PATTERN}(?:[\\/]|$)`)

// A file:/// frame names a local path; a malformed one or one with a host (a share) names nothing we can judge, so it returns null.
function frameLocalPath(framePath: string): string | null {
  if (!framePath.startsWith('file:')) return framePath
  try {
    const url = new URL(framePath)
    if (url.hostname !== '' && url.hostname !== 'localhost') return null
    return fileURLToPath(url)
  } catch {
    return null
  }
}

function isUnderRootByRealPath(framePath: string, cwd: string): boolean {
  try {
    const realRoot = normalizeDarwinSystemAlias(foldPath(canonicalize(fs.realpathSync.native(cwd))))
    const realFrame = normalizeDarwinSystemAlias(foldPath(canonicalize(fs.realpathSync.native(path.resolve(cwd, framePath)))))
    return isPathUnderRoot(realFrame, realRoot)
  } catch {
    return false
  }
}

function isProjectFrame(rawFramePath: string, cwd: string): boolean {
  if (rawFramePath.startsWith('node:')) return false
  if (rawFramePath === '' || rawFramePath === 'Native Method' || rawFramePath === 'Unknown Source') return false
  if (/^<.+>$/.test(rawFramePath)) return false
  const framePath = frameLocalPath(rawFramePath)
  if (framePath === null || DEPENDENCY_DIR_RE.test(framePath)) return false
  const normalCwd = normalizeDarwinSystemAlias(foldPath(canonicalize(cwd)))
  const normalAbs = normalizeDarwinSystemAlias(foldPath(canonicalize(framePath, cwd)))
  if (isPathUnderRoot(normalAbs, normalCwd)) {
    return true
  }
  // A frame typed through a link (a linked temp or home, a macOS alias, a short Windows name) names the same file as a cwd the OS reports by its real path, so judge the real spelling of both.
  if (isUnderRootByRealPath(framePath, cwd)) return true
  if (framePath.includes('site-packages') || framePath.includes('lib/python')) return false
  if (framePath.includes('/rustc/')) return false
  if (framePath.includes('.cargo/registry') || framePath.includes('.cargo\\registry')) return false
  if (!path.isAbsolute(framePath) && !framePath.startsWith('..')) return true
  return false
}

const JVM_SOURCE_FILE_RE = /^[^/\\:]+\.(?:java|kt|scala|groovy)$/i

// A JVM frame holds only a file name, so its project path is built from the class: `com.acme.Order$Inner.run` in `Order.java` is `com/acme/Order.java`, an inner class belonging to its outer file.
function jvmFramePath(frame: TraceFrame): string | null {
  if (!JVM_SOURCE_FILE_RE.test(frame.file)) return null
  const method = frame.func.lastIndexOf('.')
  if (method <= 0) return null
  const cls = frame.func.slice(frame.func.lastIndexOf('/') + 1, method)
  const dollar = cls.indexOf('$')
  const outer = dollar >= 0 ? cls.slice(0, dollar) : cls
  const pkg = outer.lastIndexOf('.') >= 0 ? outer.slice(0, outer.lastIndexOf('.')).replace(/\./g, '/') + '/' : ''
  return foldPath(pkg + frame.file)
}

// The frames of one trace that belong to the project. A JVM frame counts when an indexed file ends with its built path; when no JVM frame of the trace matches, all are kept, as the index may not hold the project.
function projectFramesOf(frames: TraceFrame[], cwd: string, indexedPaths: () => string[]): TraceFrame[] {
  const candidates = frames.filter((f) => isProjectFrame(f.file, cwd))
  const jvmPaths = candidates.map((f) => jvmFramePath(f))
  if (jvmPaths.every((p) => p === null)) return candidates
  const indexed = indexedPaths()
  const matches = jvmPaths.map((p) => p !== null && indexed.some((i) => i === p || i.endsWith('/' + p)))
  if (!matches.some(Boolean)) return candidates
  return candidates.filter((_f, idx) => jvmPaths[idx] === null || matches[idx] === true)
}

function resolveFrameSymbol(frame: TraceFrame, projectRoot: string): { key: string; name: string; kind: string; filePath: string; lineStart: number; lineEnd: number; body: string } | null {
  const filePath = resolveIndexPath(frame.file, projectRoot)
  const syms = querySymbols({ filePath, limit: ALL_SYMBOLS_IN_FILE_LIMIT })
  const match = enclosingSymbol(syms, frame.lineNo)
  if (match === null) return null
  return {
    key: `${match.filePath}::${match.name}`,
    name: match.name,
    kind: match.kind,
    filePath: match.filePath,
    lineStart: match.lineStart,
    lineEnd: match.lineEnd,
    body: resolveBody(match),
  }
}

type ResolvedFrame = NonNullable<ReturnType<typeof resolveFrameSymbol>>

// Body lookups of one trace: a host-denied file is tallied, so one denied frame never hides the other frames.
interface BodyTally {
  resolved: number
  denied: ReadDeniedError[]
}

// A frame's enclosing symbol, or null when none encloses it, or 'denied' when the host denies its file.
function lookupFrameBody(frame: TraceFrame, projectRoot: string, tally: BodyTally): ResolvedFrame | null | 'denied' {
  try {
    const resolved = resolveFrameSymbol(frame, projectRoot)
    if (resolved !== null) tally.resolved++
    return resolved
  } catch (err) {
    if (!(err instanceof ReadDeniedError)) throw err
    tally.denied.push(err)
    return 'denied'
  }
}

function formatFrameBody(frame: TraceFrame, projectRoot: string, seen: Map<string, boolean>, tally: BodyTally): string[] {
  const resolved = lookupFrameBody(frame, projectRoot, tally)
  if (resolved === 'denied') return [`    # body: the host denies reading ${echoedValue(frame.file)}`]
  if (resolved === null) {
    return [`    # body: No symbols enclosing line ${frame.lineNo} in ${echoedValue(frame.file)}`]
  }
  // The symbol's name is stored file text, so it is redacted here: resolveBody redacts the body, not the name beside it.
  const header = redactReadText(`    # body: ${displaySafeText(resolved.name)}  ${displaySafeText(resolved.kind)}  ${formatSymbolLocation(displaySafeText(resolved.filePath), resolved.lineStart, resolved.lineEnd)}`)
  if (seen.has(resolved.key)) {
    return [`${header} (same as above)`]
  }
  seen.set(resolved.key, true)
  return [header, resolved.body]
}

export function cmdTrace(src: string | undefined, opts: { keep?: string; json?: boolean; bodies?: boolean }): void {
  // Redacted whole before parsing, so a frame's source context and the exception message (text and --json alike) carry the placeholder, never a secret the traceback quoted; --bodies text is redacted by resolveBody.
  const text = redactReadText(readInput(src))
  const blocks = parseTracebacks(text)
  if (blocks.length === 0) {
    process.stderr.write('token-goat: no traceback found\n')
    process.exitCode = 0
    return
  }
  const cwd = process.cwd()
  const keepN = opts.keep !== undefined ? requireNonNegativeStrictInt('--keep', opts.keep) : 0

  let indexedCache: string[] | null = null
  const indexedPaths = (): string[] => {
    indexedCache ??= indexedFileList(cwd).map((f) => foldPath(f.filePath).replace(/\\/g, '/'))
    return indexedCache
  }
  const projectFrames = blocks.map((b) => projectFramesOf(b.frames, cwd, indexedPaths))

  const filtered = blocks.map((b, blockIndex) => {
    let frames = (projectFrames[blockIndex] ?? [])
      .map((f) => ({ ...f, file: frameLocalPath(f.file) ?? f.file }))
    if (keepN > 0 && frames.length > keepN) {
      frames = b.innermostFirst === true ? frames.slice(0, keepN) : frames.slice(frames.length - keepN)
    }
    return { frames, exception: b.exception }
  })

  if (opts.bodies === true) {
    warnIfFilesStale(filtered.flatMap((b) => b.frames.map((f) => resolveIndexPath(f.file, cwd))), 'trace')
  }

  if (opts.json === true) {
    if (opts.bodies !== true) {
      process.stdout.write(displaySafeJson({ tracebacks: filtered }) + '\n')
      return
    }
    const seenJson = new Map<string, boolean>()
    const jsonTally: BodyTally = { resolved: 0, denied: [] }
    const withBodies = filtered.map((b) => ({
      ...b,
      frames: b.frames.map((f) => {
        const resolved = lookupFrameBody(f, cwd, jsonTally)
        if (resolved === 'denied') return { ...f, bodyDenied: true }
        if (resolved === null) return { ...f }
        if (seenJson.has(resolved.key)) {
          return { ...f, bodyDuplicateOf: resolved.key }
        }
        seenJson.set(resolved.key, true)
        return {
          ...f,
          bodySymbol: { name: resolved.name, kind: resolved.kind, filePath: resolved.filePath, lineStart: resolved.lineStart, lineEnd: resolved.lineEnd },
          body: resolved.body,
        }
      }),
    }))
    const [firstDenial] = jsonTally.denied
    if (firstDenial !== undefined && jsonTally.resolved === 0) throw firstDenial
    process.stdout.write(redactReadJson({ tracebacks: withBodies }) + '\n')
    return
  }

  const seenBodies = new Map<string, boolean>()
  const bodyTally: BodyTally = { resolved: 0, denied: [] }

  for (const [blockIndex, block] of filtered.entries()) {
    process.stdout.write('Traceback (most recent call last):\n')
    const projectFrameCount = projectFrames[blockIndex]?.length ?? 0
    const droppedByKeep = projectFrameCount - block.frames.length
    if (droppedByKeep > 0) {
      process.stdout.write(`  ...(${countNoun(droppedByKeep, 'more frame')} elided; use a higher --keep to see more)\n`)
    }
    for (const f of block.frames) {
      process.stdout.write(`  File "${displaySafeText(f.file)}", line ${f.lineNo}, in ${displaySafeText(f.func)}\n`)
      if (f.context) process.stdout.write(`    ${displaySafeText(f.context)}\n`)
      if (opts.bodies === true) {
        for (const line of formatFrameBody(f, cwd, seenBodies, bodyTally)) process.stdout.write(`${line}\n`)
      }
    }
    if (block.frames.length === 0) {
      const preFilterCount = blocks[blockIndex]?.frames.length ?? 0
      process.stdout.write(`  (${filteredSubject(preFilterCount, 'frame', 'frames').subject} filtered out as non-project -- this traceback runs entirely through dependency or runtime code)\n`)
    }
    if (block.exception) process.stdout.write(`${displaySafeText(block.exception)}\n`)
    process.stdout.write('\n')
  }
  // Only a trace in which every body was denied fails, as it did before denials were shown per frame.
  const [firstDenial] = bodyTally.denied
  if (firstDenial !== undefined && bodyTally.resolved === 0) throw firstDenial
}
