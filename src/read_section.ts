import * as fs from 'node:fs'

import { getFileEntry, querySymbols } from './index_reader.js'
import { ATX_CLASS_BREAK_RE, matchAtxHeading } from './line_matchers.js'
import { eachUnfencedLine } from './markdown_lines.js'
import { languageHasFlag } from './language_specs.js'
import { detectLanguage } from './parser_types.js'
import { fingerprintContent } from './fingerprint.js'
import { redactReadJson, redactReadText } from './fence_cap.js'
import { findFileSpecSeparator, guardText, healStaleIndex, readFileText, readRedactedFileText, recordReadStat, resolveAgainstProjectRoot, sumFileSizes } from './read_commands.js'
import { stripHtmlIdSpelling, parseCrossFileMultiSpec } from './read_spec.js'
import { didYouMean, filterSimilarHeadings } from './read_suggest.js'
import { listSections, readSection, type SectionResult } from './section_reader.js'
import type { SectionReadEvidence } from './served_extent.js'
import { sourceLines } from './source_lines.js'
import { compileGrepMatcher, countNoun } from './util.js'
import { grepFilteredToEmptyNotice } from './filter_notice.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'
import { fileNotFoundError } from './could_not_read.js'

// `readSection` only ever resolves headings from the file's own text; a non-heading html element (`<section id="chart1-panel">`) is invisible to it even after the extractor spans its whole element (html.ts::extractHtml), because that span lives in the symbols table, not in the file's heading list. Fall back to an html_id symbol lookup for html files only, so `section "file.html::chart1-panel"` (or the `#chart1-panel` spelling) resolves the same element `read`/`symbol` already do.
function htmlIdSectionFallback(filePath: string, heading: string): SectionResult | null {
  if (detectLanguage(filePath) !== 'html') return null
  healStaleIndex(filePath)
  const hit = querySymbols({ name: stripHtmlIdSpelling(heading, filePath), filePath, kind: 'html_id', limit: 1 })[0]
  if (hit === undefined) return null
  const text = readRedactedFileText(filePath)
  if (text === null) return null
  const lines = sourceLines(text)
  return { heading: hit.name, content: lines.slice(hit.lineStart - 1, hit.lineEnd).join('\n'), lineStart: hit.lineStart, lineEnd: hit.lineEnd }
}

/** Whether `p` is a folder, or its status cannot be read at all (access denied, busy): either way no heading can come out of it, and the caller says so instead of throwing. A missing entry is neither. */
function isDirectoryOrUnexaminable(p: string): boolean {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return true
  }
}

/** Extensions of text files with no outline to show: their hint names a read of their first lines instead. */
const PROSE_TEXT_FILE_RE = /\.(?:md|txt|rst)$/i
/** Lines a no-heading text file's read hint covers; a shorter file is named to its real last line. */
const TEXT_HINT_LINES = 80

/** The `token-goat read` line for a text file with no headings, or null when the file has no text. */
function textReadHint(specFilePath: string, text: string): string | null {
  if (text.length === 0) return null
  const lineCount = text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  return `Try: token-goat read ${quotedArg(specFilePath)} ${quotedArg(`1-${Math.min(TEXT_HINT_LINES, lineCount)}`)}`
}

export const AMBIGUOUS_HEADING_LIMIT = 10

/** Masked text and raw-byte fingerprint of each file, read once for a whole call that names several headings. */
export interface SectionReadCache {
  text(p: string): string | null
  sha(p: string): string | null
}

function makeSectionReadCache(): SectionReadCache {
  const seen = new Map<string, { text: string | null; sha: string | null }>()
  const load = (p: string): { text: string | null; sha: string | null } => {
    const hit = seen.get(p)
    if (hit !== undefined) return hit
    let sha: string | null = null
    const raw = readFileText(p, { onRawBuffer: (bytes) => { sha = fingerprintContent(bytes) } })
    const entry = { text: raw === null ? null : redactReadText(raw), sha }
    seen.set(p, entry)
    return entry
  }
  return { text: (p) => load(p).text, sha: (p) => load(p).sha }
}

export interface SectionOptions {
  spec: string
  json?: boolean
  /** Internal: true when run as a sub-call of runSectionMulti, which tallies fullSourceBytes once for the whole call rather than once per heading. */
  suppressStat?: boolean
  /** Project root to scope relative paths against. Defaults to process.cwd() when unset, matching runRead/runSymbol's projectRoot option. */
  projectRoot?: string
  /** Maximum number of content lines to return from the top of the section. */
  maxLines?: number
  /** Keep only the section body lines matching this pattern (regex, literal substring when invalid), each under its nearest sub-heading. */
  grep?: string
  /** Internal: capture read-time evidence for the hidden section-read receipt option. */
  onServedSection?: (evidence: SectionReadEvidence) => void
  /** Internal: the reads a multi-heading call shares, so each file is read and masked once. */
  readCache?: SectionReadCache
}

// Keeps the section's own first line plus each matching line, preceded once by the nearest heading line above it, so a surviving line stays attributable to its sub-section.
function filterBodyByGrep(content: string, pattern: string): { content: string; matched: number; total: number } {
  const matches = compileGrepMatcher(pattern)
  const lines = content.split('\n')
  const out: string[] = []
  let matched = 0
  let pendingHeading: string | null = null
  // An ATX heading may be indented up to three spaces; a `#` comment inside a code fence is not a heading.
  const unfenced = new Set(Array.from(eachUnfencedLine(lines), ([i]) => i))
  for (const [i, line] of lines.entries()) {
    const isHeading = unfenced.has(i) && matchAtxHeading(line, ATX_CLASS_BREAK_RE, true) !== null
    if (i === 0 && isHeading) out.push(line)
    else if (isHeading) pendingHeading = line
    const hit = matches(line)
    if (hit) matched++
    if (!hit || (i === 0 && isHeading)) continue
    if (pendingHeading !== null && pendingHeading !== line) out.push(pendingHeading)
    pendingHeading = null
    out.push(line)
  }
  return { content: out.join('\n'), matched, total: lines.length }
}

export function literalHeadingExists(filePath: string, heading: string, readCache?: SectionReadCache): boolean {
  const ordinalMatch = /^([^\r\n]+)#(\d+)$/.exec(heading)
  const base = (ordinalMatch?.[1] ?? heading).trim().toLowerCase()
  if (base.length === 0) return false
  return listSections(filePath, readCache === undefined ? readRedactedFileText : (p) => readCache.text(p)).some((h) => h.trim().toLowerCase() === base)
}

export { findFileSpecSeparator as findSectionSeparator } from './read_commands.js'

export function runSection(opts: SectionOptions): { text: string; code: number } {
  const crossFilePairs = parseCrossFileMultiSpec(opts.spec)
  if (crossFilePairs !== null) return runSectionCrossFile(crossFilePairs, opts)

  const colonIdx = findFileSpecSeparator(opts.spec, opts.projectRoot)
  if (colonIdx === -1) {
    return { text: `Invalid section spec — expected "file::Heading", got: ${opts.spec}`, code: 1 }
  }
  const specFilePath = opts.spec.slice(0, colonIdx)
  const filePath = resolveAgainstProjectRoot(specFilePath, opts.projectRoot)
  const heading = opts.spec.slice(colonIdx + 2)

  if (heading.includes(',')) {
    const commaCache = opts.readCache ?? makeSectionReadCache()
    if (!literalHeadingExists(filePath, heading, commaCache)) {
      const multiHeadings = heading.split(',').map((h) => h.trim()).filter((h) => h.length > 0)
      if (multiHeadings.length > 1) return runSectionMulti(specFilePath, filePath, multiHeadings, opts, commaCache)
    }
  }

  let rawSourceSha: string | null = null
  let rawSourceStable = true
  const cache = opts.readCache
  const baseReader = cache === undefined ? readRedactedFileText : (p: string) => cache.text(p)
  const sectionReader =
    cache !== undefined || opts.onServedSection === undefined
      ? baseReader
      : (p: string) => {
          const text = readFileText(p, {
            onRawBuffer: (bytes) => {
              const nextSha = fingerprintContent(bytes)
              if (rawSourceSha === null) rawSourceSha = nextSha
              else if (rawSourceSha !== nextSha) rawSourceStable = false
            },
          })
          return text === null ? null : redactReadText(text)
        }
  const sectionResult = readSection(filePath, heading, sectionReader)
  if (cache !== undefined) rawSourceSha = cache.sha(filePath)
  const result = sectionResult ?? htmlIdSectionFallback(filePath, heading)
  if (result === null) {
    if (!fs.existsSync(filePath)) {
      return { text: fileNotFoundError(filePath).message, code: 1 }
    }
    const ordSpec = /^(.*?)#(\d+)$/.exec(heading)
    const ordBase = ordSpec?.[1]?.trim()
    if (ordBase !== undefined && ordBase.length > 0) {
      const baseResult = readSection(filePath, ordBase, baseReader)
      if (baseResult !== null && baseResult.redirectedFrom !== undefined) {
        // A shortened heading resolves by a redirect, so `#N` has no occurrences of it to count: name the full heading instead of a count of one.
        return {
          text: `Heading ${quotedArg(ordBase)} is a shortened form of ${quotedArg(baseResult.heading)} in ${quotedArg(specFilePath)}; an ordinal counts exact headings, so use ${quotedArg(`${specFilePath}::${baseResult.heading}`)}`,
          code: 1,
        }
      }
      if (baseResult !== null) {
        const total = baseResult.occurrences?.length ?? 1
        return {
          text:
            `Heading ${quotedArg(ordBase)} has ${countNoun(total, 'occurrence')} in ${quotedArg(specFilePath)}; ` +
            `valid ordinals are #1 to #${total}`,
          code: 1,
        }
      }
    }
    const messages = [`Section ${quotedArg(heading)} not found in ${quotedArg(filePath)}`]
    const allHeadings = listSections(filePath, baseReader)
    const available = filterSimilarHeadings(allHeadings, heading)
    if (available.length > 0) messages.push(didYouMean(available))
    else if (allHeadings.length === 0) {
      const unreadable = isDirectoryOrUnexaminable(filePath) || baseReader(filePath) === null
      messages.push(unreadable ? `${quotedArg(specFilePath)} could not be read` : `${quotedArg(specFilePath)} has no headings`)
      // An unindexed source file gets the outline command, which indexes it on the way; an indexed file and a data or prose file keep their text.
      if (!unreadable && getFileEntry(filePath) === null && languageHasFlag(detectLanguage(filePath), 'sourceHints')) {
        messages.push(`Try: token-goat outline ${quotedArg(specFilePath)}`)
      }
      // A text, Markdown or rst file has no outline, so the hint names a read of its first lines.
      else if (!unreadable && PROSE_TEXT_FILE_RE.test(filePath)) {
        const hint = textReadHint(specFilePath, baseReader(filePath) ?? '')
        if (hint !== null) messages.push(hint)
      }
    }
    else messages.push(`Try: token-goat outline ${quotedArg(specFilePath)}`)
    if (querySymbols({ name: heading, filePath, limit: 1 }).length > 0) {
      messages.push(`${quotedArg(heading)} is a code symbol, not a heading: token-goat read ${quotedArg(`${specFilePath}::${heading}`)}`)
    }
    return { text: messages.join('\n'), code: 1 }
  }

  if (result.occurrences !== undefined) {
    const lines = [
      `Ambiguous heading ${quotedArg(heading)} in ${quotedArg(specFilePath)}: ` +
        `${countNoun(result.occurrences.length, 'heading')} match. ` +
        `Retry with one of the qualified commands below to pick one:`,
    ]
    for (const [i, line] of result.occurrences.slice(0, AMBIGUOUS_HEADING_LIMIT).entries()) {
      lines.push(`  - line ${line}  ->  token-goat section ${quotedArg(`${specFilePath}::${heading}#${i + 1}`)}`)
    }
    if (result.occurrences.length > AMBIGUOUS_HEADING_LIMIT) {
      lines.push(`  (${result.occurrences.length - AMBIGUOUS_HEADING_LIMIT} more not shown)`)
    }
    return { text: lines.join('\n'), code: 1 }
  }

  const kind = result.redirectedFrom !== undefined ? 'section_replacement' : 'section_read'
  const fullSourceBytes = sumFileSizes([filePath])

  let content = result.content
  let lineEnd = result.lineEnd
  let truncatedNotice = ''
  let grepNote = ''
  let grepStats: { matched: number; total: number } | null = null

  if (opts.grep !== undefined) {
    const filtered = filterBodyByGrep(content, opts.grep)
    grepStats = { matched: filtered.matched, total: filtered.total }
    grepNote = filtered.matched === 0 ? `\n${grepFilteredToEmptyNotice(filtered.total, opts.grep, 'line', 'lines')}` : `\n${filtered.matched} of ${filtered.total} lines matched`
    content = filtered.matched === 0 ? '' : filtered.content
  }

  if (opts.maxLines !== undefined && opts.maxLines > 0) {
    const lines = content.split('\n')
    if (lines.length > opts.maxLines) {
      const remaining = lines.length - opts.maxLines
      content = lines.slice(0, opts.maxLines).join('\n')
      // With --grep the kept lines are scattered through the section, so the first maxLines of them say nothing about a contiguous range; the header keeps the span they were drawn from.
      if (opts.grep === undefined) lineEnd = Math.min(result.lineEnd, result.lineStart + opts.maxLines - 1)
      truncatedNotice = `\n... (${countNoun(remaining, 'more line')} not shown; pass a larger --max-lines or omit to read full section)`
    }
  }

  if (opts.json === true) {
    const jsonPayload: Record<string, unknown> = {
      ...result,
      content,
      lineEnd,
      ...(grepStats !== null ? { grep: opts.grep, matchedLines: grepStats.matched, sectionLines: grepStats.total } : {}),
      ...(opts.maxLines !== undefined && opts.maxLines > 0
        ? {
            totalLines: result.content.split('\n').length,
            shownLines: content.split('\n').length,
            truncated: truncatedNotice.length > 0,
          }
        : {}),
    }
    const text = redactReadJson(jsonPayload)
    if (opts.suppressStat !== true) recordReadStat(kind, fullSourceBytes, text, heading)
    return { text, code: 0 }
  }

  const redirectNote =
    result.redirectedFrom !== undefined ? ` (redirected from: ${echoedValue(result.redirectedFrom)})` : ''
  const text = guardText(
    `# ${result.heading} — ${filePath}:${result.lineStart}-${lineEnd}${redirectNote}${content.length > 0 ? `\n${content}` : ''}${truncatedNotice}${grepNote}`,
    'heading',
    // With --grep the kept lines are scattered through the section, so no window of the file follows from where the cut fell.
    opts.grep === undefined
      ? { headerLines: 1, firstLine: result.lineStart, lastLine: lineEnd, command: (start, end) => `token-goat read ${quotedArg(`${filePath}@${start}-${end}`)}` }
      : undefined,
    [filePath],
  )
  if (opts.suppressStat !== true) recordReadStat(kind, fullSourceBytes, text, heading)
  if (
    sectionResult !== null &&
    opts.onServedSection !== undefined &&
    rawSourceStable &&
    rawSourceSha !== null &&
    opts.grep === undefined &&
    opts.maxLines === undefined &&
    opts.suppressStat !== true &&
    result.occurrences === undefined &&
    result.redirectedFrom === undefined
  ) {
    opts.onServedSection({
      filePath,
      target: heading,
      start: result.lineStart,
      end: lineEnd,
      sourceSha: rawSourceSha,
    })
  }
  return { text, code: 0 }
}

// Names the cut and the command that prints a subsumed heading when --max-lines hid it from its parent.
function subsumedNotice(
  parent: { heading: string; lineStart: number; lineEnd: number },
  child: { lineStart: number; lineEnd: number },
  request: string,
  specFile: string,
  opts: SectionOptions,
): string {
  const base = `(already included in section ${quotedArg(parent.heading)}, lines ${child.lineStart}-${child.lineEnd}`
  if (opts.maxLines === undefined || opts.grep !== undefined) return `${base})`
  const shownEnd = Math.min(parent.lineEnd, parent.lineStart + opts.maxLines - 1)
  if (shownEnd >= child.lineEnd) return `${base})`
  const command = `token-goat section ${quotedArg(`${specFile}::${request}`)}`
  return `${base}, past the --max-lines cut at line ${shownEnd}; ${command} prints it)`
}

export function runSectionMulti(
  specFilePath: string,
  resolvedFilePath: string,
  headings: string[],
  opts: SectionOptions,
  readCache: SectionReadCache = makeSectionReadCache(),
): { text: string; code: number } {
  let anyFound = false
  const jsonOut: Record<string, unknown> = {}
  const textBlocks: string[] = []
  const includedSections: { heading: string; lineStart: number; lineEnd: number }[] = []

  for (const heading of headings) {
    const sectionResult = readSection(resolvedFilePath, heading, (p) => readCache.text(p))
    if (sectionResult !== null) {
      const parent = includedSections.find(
        (p) => sectionResult.lineStart >= p.lineStart && sectionResult.lineEnd <= p.lineEnd,
      )
      if (parent !== undefined) {
        anyFound = true
        const notice = subsumedNotice(parent, sectionResult, heading, specFilePath, opts)
        if (opts.json === true) {
          jsonOut[heading] = {
            heading: sectionResult.heading,
            subsumedBy: parent.heading,
            lineStart: sectionResult.lineStart,
            lineEnd: sectionResult.lineEnd,
            notice,
          }
          continue
        }
        textBlocks.push(
          `${heading}:\n# ${sectionResult.heading} — ${specFilePath}:${sectionResult.lineStart}-${sectionResult.lineEnd}\n${notice}`,
        )
        continue
      }
      // A heading that matched twice printed only its list of matches, so its range is not shown text.
      if (sectionResult.occurrences === undefined) {
        includedSections.push({
          heading: sectionResult.heading,
          lineStart: sectionResult.lineStart,
          lineEnd: sectionResult.lineEnd,
        })
      }
    }

    const sub = runSection({ ...opts, spec: `${specFilePath}::${heading}`, suppressStat: true, readCache })
    if (sub.code === 0) anyFound = true
    if (opts.json === true) {
      jsonOut[heading] = sub.code === 0 ? (JSON.parse(sub.text) as unknown) : { error: sub.text }
      continue
    }
    textBlocks.push(`${heading}:\n${sub.text}`)
  }

  const fullSourceBytes = sumFileSizes([resolvedFilePath])
  const text = opts.json === true ? redactReadJson(jsonOut) : textBlocks.join('\n\n')
  if (anyFound) recordReadStat('section_read', fullSourceBytes, text, opts.spec)
  return { text, code: anyFound ? 0 : 1 }
}

export function runSectionCrossFile(pairs: { file: string; symbol: string }[], opts: SectionOptions): { text: string; code: number } {
  let anyFound = false
  const jsonOut: Record<string, unknown> = {}
  const textBlocks: string[] = []
  const includedByFile = new Map<string, { heading: string; lineStart: number; lineEnd: number }[]>()

  const distinctFiles = new Set(pairs.map((p) => p.file))
  const keyFor = (p: { file: string; symbol: string }): string =>
    distinctFiles.size === 1 ? p.symbol : `${p.file}::${p.symbol}`

  const readCache = makeSectionReadCache()
  for (const { file, symbol: heading } of pairs) {
    const resolved = resolveAgainstProjectRoot(file, opts.projectRoot)
    const sectionResult = readSection(resolved, heading, (p) => readCache.text(p))
    const key = keyFor({ file, symbol: heading })
    const fileIncluded = includedByFile.get(resolved) ?? []

    if (sectionResult !== null) {
      const parent = fileIncluded.find(
        (p) => sectionResult.lineStart >= p.lineStart && sectionResult.lineEnd <= p.lineEnd,
      )
      if (parent !== undefined) {
        anyFound = true
        const notice = subsumedNotice(parent, sectionResult, heading, file, opts)
        if (opts.json === true) {
          jsonOut[key] = {
            heading: sectionResult.heading,
            subsumedBy: parent.heading,
            lineStart: sectionResult.lineStart,
            lineEnd: sectionResult.lineEnd,
            notice,
          }
          continue
        }
        textBlocks.push(
          `${key}:\n# ${sectionResult.heading} — ${file}:${sectionResult.lineStart}-${sectionResult.lineEnd}\n${notice}`,
        )
        continue
      }
      // A heading that matched twice printed only its list of matches, so its range is not shown text.
      if (sectionResult.occurrences === undefined) {
        fileIncluded.push({
          heading: sectionResult.heading,
          lineStart: sectionResult.lineStart,
          lineEnd: sectionResult.lineEnd,
        })
        includedByFile.set(resolved, fileIncluded)
      }
    }

    const sub = runSection({ ...opts, spec: `${file}::${heading}`, suppressStat: true, readCache })
    if (sub.code === 0) anyFound = true
    if (opts.json === true) {
      jsonOut[key] = sub.code === 0 ? (JSON.parse(sub.text) as unknown) : { error: sub.text }
      continue
    }
    textBlocks.push(`${key}:\n${sub.text}`)
  }

  const text = opts.json === true ? redactReadJson(jsonOut) : textBlocks.join('\n\n')
  if (anyFound) {
    const fullSourceBytes = sumFileSizes(Array.from(distinctFiles, (f) => resolveAgainstProjectRoot(f, opts.projectRoot)))
    recordReadStat('section_read', fullSourceBytes, text, opts.spec)
  }
  return { text, code: anyFound ? 0 : 1 }
}
