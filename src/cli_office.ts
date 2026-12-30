import * as fs from 'node:fs'

import { CliError, out, requireNonNegativeInt, requirePositiveInt } from './cli.js'
import { _applyFiltersAndPrint } from './cli_cached_output.js'
import { formatCsvTable, parseColumnList, parseWhereSpecs, quoteCsvCell } from './csv_query.js'
import { parse as parseCsv } from 'csv-parse/sync'
import { docxOutline, docxTables, docxText, formatDocxTables } from './docx_extract.js'
import { emitErr } from './emit.js'
import { assertReadAllowed } from './read_deny.js'
import { UNTRUSTED_FILE_TAG } from './injection_scan.js'
import { displaySafeJson, displaySafePath, displaySafeText } from './paths.js'
import { pptxNotesText, pptxOutline, pptxSlideText, pptxTextGrep } from './pptx_extract.js'
import {
  guardJsonRows,
  runPdfExtractText,
  runPdfLocate,
  runPdfMeta,
  runPdfOutline,
} from './read_commands.js'
import { withSettingsRead } from './config.js'
import { fenceResultCell, guardAndFenceFileText, redactCutPieces, redactKeyedValue, redactReadText, redactResultByColumn } from './fence_cap.js'
import { redactSecrets } from './secret_redact.js'
import { parseShareUrl, resolveLocalPath } from './sharepoint_resolve.js'
import { recordStat, savedTokensFromBytes } from './stats.js'
import {
  buildTranscriptOutline,
  formatCues,
  formatTimestamp,
  parseSliceOptions,
  readTranscript,
  sliceTranscript,
} from './transcript_extract.js'
import { fenceFileFieldIfMatched, fenceJsonStrings } from './untrusted_fence.js'
import { cappedSourceBytesSaved, countNoun, redactUrlQuery } from './util.js'
import { extractVideoChapters } from './video_chapters.js'
import {
  formatXlsxColumns,
  formatXlsxRange,
  headSheet as xlsxHeadSheet,
  listSheets as xlsxListSheets,
  querySheet as xlsxQuerySheet,
  rangeSheet as xlsxRangeSheet,
  rangeSheetWithHeader as xlsxRangeSheetWithHeader,
  xlsxColumns,
} from './xlsx_extract.js'

export function fileSizeOrZero(filePath: string): number {
  try {
    return fs.statSync(filePath).size
  } catch {
    return 0
  }
}

export function recordDocStat(kind: string, file: string, emitted: string): void {
  const fullSourceBytes = fileSizeOrZero(file)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(emitted, 'utf8'))
  recordStat(kind, bytesSaved, savedTokensFromBytes(bytesSaved))
}

export function recordXlsxStat(kind: string, file: string, emitted: string): void {
  const fullSourceBytes = fileSizeOrZero(file)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(emitted, 'utf8'))
  recordStat(kind, bytesSaved, savedTokensFromBytes(bytesSaved))
}

/** The line `pdf-meta` prints for a PDF with no text layer; `pdf-extract` and `pdf-locate` print it when the pages read hold no text. */
const PDF_NO_TEXT_LAYER_LINE = 'Text layer: no (likely scanned/image-only; pdf-extract will return little or no text)'

export async function cmdPdfExtract(
  file: string,
  opts: { pages?: string; head?: string; tail?: string; grep?: string; section?: string; maxMatches?: string; layout?: boolean; full?: boolean; lines?: string },
): Promise<void> {
  assertReadAllowed(file)
  const result = await runPdfExtractText(file, opts.pages, opts.layout === true)
  const text = redactCutPieces(result.pageTexts ?? [result.text]).join('\n\n')
  const printed = _applyFiltersAndPrint(text, opts, true, UNTRUSTED_FILE_TAG)
  // On stderr after the body, as the recall filters' own notes are: stdout is fenced document text, where a token-goat line would read as part of the document.
  if (result.pagesNote !== undefined) emitErr(result.pagesNote)
  if (result.text.trim() === '') emitErr(PDF_NO_TEXT_LAYER_LINE)
  const fullSourceBytes = fileSizeOrZero(file)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(printed, 'utf8'))
  recordStat('pdf_extract', bytesSaved, savedTokensFromBytes(bytesSaved))
}

export async function cmdPdfLocate(
  file: string,
  pattern: string,
  opts: { ignoreCase?: boolean; maxMatches?: string; context?: string; pages?: string; json?: boolean },
): Promise<void> {
  assertReadAllowed(file)
  const locateOpts: { ignoreCase?: boolean; maxMatches?: number; context?: number; pages?: string } = {
    ignoreCase: opts.ignoreCase === true,
  }
  if (opts.maxMatches !== undefined) locateOpts.maxMatches = requirePositiveInt('--max-matches', opts.maxMatches)
  if (opts.context !== undefined) locateOpts.context = requirePositiveInt('--context', opts.context)
  if (opts.pages !== undefined) locateOpts.pages = opts.pages
  const { matches, truncated, pagesNote, pagesHadText } = await runPdfLocate(file, pattern, locateOpts)

  const pages = matches.map((m) => m.page)
  let printed: string
  if (opts.json === true) {
    const fencedMatches = matches.map((m) => ({ ...m, snippet: fenceFileFieldIfMatched(m.snippet) }))
    printed = displaySafeJson({ file, pattern, matchCount: fencedMatches.length, truncated, pages, matches: fencedMatches })
    out(printed)
  } else if (matches.length === 0) {
    printed = '(no matches)'
    out(printed)
  } else {
    const lines = matches.map((m) => `p${m.page}: ${m.snippet}`)
    const summary = truncated
      ? `at least ${countNoun(matches.length, 'match', 'matches')} across at least ${countNoun(pages.length, 'page')}; scan stopped at --max-matches, raise it for more`
      : `${countNoun(matches.length, 'match', 'matches')} across ${countNoun(pages.length, 'page')}`
    printed = guardAndFenceFileText(`${lines.join('\n')}\n\n${summary}`, 'pdf-locate')
    out(printed)
  }
  if (pagesNote !== undefined) emitErr(pagesNote)
  if (!pagesHadText) emitErr(PDF_NO_TEXT_LAYER_LINE)
  const fullSourceBytes = fileSizeOrZero(file)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(printed, 'utf8'))
  recordStat('pdf_locate', bytesSaved, savedTokensFromBytes(bytesSaved))
}

export async function cmdPdfOutline(file: string, opts: { json?: boolean }): Promise<void> {
  assertReadAllowed(file)
  const entries = await runPdfOutline(file)
  if (entries.length === 0) {
    if (opts.json === true) {
      out(displaySafeJson([]))
    } else {
      out('no bookmarks in this PDF; try pdf-extract')
    }
    return
  }
  const text =
    opts.json === true
      ? displaySafeJson(entries.map((e) => ({ ...e, title: fenceFileFieldIfMatched(e.title) })))
      : guardAndFenceFileText(entries.map((e) => `${'  '.repeat(e.level)}${e.title}${e.page !== null ? `  (p.${e.page})` : ''}`).join('\n'), 'pdf-outline')
  out(text)
  const fullSourceBytes = fileSizeOrZero(file)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(text, 'utf8'))
  recordStat('pdf_outline', bytesSaved, savedTokensFromBytes(bytesSaved))
}

/** A string a document or subtitle file supplied, redacted and then fenced when it reads as an injection, for one field of a `--json` payload. */
function redactFileField(value: string): string {
  return fenceFileFieldIfMatched(redactReadText(value))
}

export async function cmdPdfMeta(file: string, opts: { json?: boolean } = {}): Promise<void> {
  assertReadAllowed(file)
  const meta = await runPdfMeta(file)
  const lines = [
    `Pages: ${meta.pageCount}`,
    `Title: ${meta.title ?? '(none)'}`,
    `Author: ${meta.author ?? '(none)'}`,
    meta.hasTextLayer ? 'Text layer: yes' : PDF_NO_TEXT_LAYER_LINE,
  ]
  const text = opts.json === true
    ? displaySafeJson({
        pageCount: meta.pageCount,
        title: meta.title === null ? null : redactFileField(meta.title),
        author: meta.author === null ? null : redactFileField(meta.author),
        hasTextLayer: meta.hasTextLayer,
      })
    : guardAndFenceFileText(lines.join('\n'), 'pdf-meta')
  out(text)
  const fullSourceBytes = fileSizeOrZero(file)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(text, 'utf8'))
  recordStat('pdf_meta', bytesSaved, savedTokensFromBytes(bytesSaved))
}

export function formatVideoTimestamp(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = Math.floor(totalSeconds % 60)
  const pad = (n: number) => n.toString().padStart(2, '0')
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
}

export function cmdVideoChapters(file: string): void {
  assertReadAllowed(file)
  const { chapters, subtitleStreams } = extractVideoChapters(file)
  const lines: string[] = []
  if (chapters.length === 0) {
    lines.push('(no chapter markers found)')
  } else {
    for (const c of chapters) {
      const title = displaySafeText(c.title ?? `Chapter ${c.index}`)
      lines.push(`${formatVideoTimestamp(c.startSeconds)} - ${formatVideoTimestamp(c.endSeconds)}  ${title}`)
    }
  }
  if (subtitleStreams.length > 0) {
    lines.push('')
    lines.push('Subtitle/caption streams:')
    for (const s of subtitleStreams) {
      const parts = [s.codec ?? 'unknown codec', s.language ?? 'unknown language', s.title ?? null].filter((p) => p !== null).map((p) => displaySafeText(p))
      lines.push(`  stream #${s.index}: ${parts.join(', ')}`)
    }
    lines.push('(extract a subtitle stream to .vtt/.srt with ffmpeg, then use transcript/transcript-outline on it)')
  }
  const text = guardAndFenceFileText(lines.join('\n'), 'video-chapters')
  out(text)
  const fullSourceBytes = fileSizeOrZero(file)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(text, 'utf8'))
  recordStat('video_chapters', bytesSaved, savedTokensFromBytes(bytesSaved))
}

export function cmdSharepointResolve(url: string): void {
  const parsed = parseShareUrl(url)
  const result = resolveLocalPath(parsed)
  if (result.resolvedPath !== null) {
    if (result.nameOnlyMatch === true) emitErr('token-goat: sharepoint-resolve: matched by file name only; no synced folder is named for this site, so this may be a different file of the same name.')
    out(result.resolvedPath)
    return
  }
  const lines = [
    `could not resolve a local synced copy for: ${displaySafeText(redactUrlQuery(url))}`,
    `tried:`,
    ...result.triedPaths.map((p) => `  ${displaySafePath(p)}`),
    result.triedPaths.length === 0
      ? '  (no OneDrive sync root found -- OneDrive may not be installed/signed in on this machine)'
      : '',
  ].filter((l) => l !== '')
  out(lines.join('\n'))
}

export async function cmdXlsxSheets(file: string, opts: { json?: boolean } = {}): Promise<void> {
  assertReadAllowed(file)
  const sheets = await xlsxListSheets(file)
  const text = opts.json === true ? displaySafeJson(sheets.map((s) => ({ name: fenceFileFieldIfMatched(s.name), ref: s.ref, rows: s.rows, cols: s.cols }))) : guardAndFenceFileText(sheets.map((s) => `${s.name}  ${s.ref}  (${s.rows} rows x ${s.cols} cols)`).join('\n'), 'xlsx-sheets')
  out(text)
  recordXlsxStat('xlsx_sheets', file, text)
}

/** CSV text whose cells are each judged with their column name; text that is not a header plus rows, or that no cell changes, comes back as written. */
function maskCsvTextByColumn(text: string): string {
  const elision = /\n(\.\.\.\([^\n]* elided; use --rows[^\n]*)$/.exec(text)
  const body = elision === null ? text : text.slice(0, elision.index)
  let parsed: string[][]
  try {
    parsed = parseCsv(body, { relax_column_count: true, skip_empty_lines: false }) as string[][]
  } catch {
    // The head text is written by quoteCsvCell, so a parse failure means it is a note and not a table; the value-shaped masking after this call still covers it.
    return text
  }
  const header = parsed[0]
  if (header === undefined) return text
  let changed = false
  const masked = parsed.map((row, r) => (r === 0 ? row : row.map((cell, i) => {
    const hidden = redactKeyedValue(header[i] ?? '', cell)
    if (hidden !== cell) changed = true
    return hidden
  })))
  if (!changed) return text
  return masked.map((row) => row.map(quoteCsvCell).join(',')).join('\n') + (elision === null ? '' : `\n${elision[1]}`)
}

export async function cmdXlsxHead(file: string, opts: { sheet?: string; rows?: string; columns?: string }): Promise<void> {
  assertReadAllowed(file)
  const rows = opts.rows !== undefined ? requireNonNegativeInt('--rows', opts.rows) : 20
  const columns = opts.columns ? parseColumnList(opts.columns) : undefined
  const head = await xlsxHeadSheet(file, opts.sheet, rows, columns)
  const text = withSettingsRead(() => guardAndFenceFileText(maskCsvTextByColumn(head), 'xlsx-head'))
  out(text)
  recordXlsxStat('xlsx_head', file, text)
}

export async function cmdXlsxColumns(file: string, opts: { sheet?: string; head?: string; json?: boolean } = {}): Promise<void> {
  assertReadAllowed(file)
  const maxRows = opts.head !== undefined ? requireNonNegativeInt('--head', opts.head) : 100
  const sampled = await xlsxColumns(file, opts.sheet, maxRows)
  // Each sample is judged with its column name, as xlsx-query judges a cell.
  const result = withSettingsRead(() => ({ ...sampled, columns: sampled.columns.map((c) => ({ ...c, sampleValues: c.sampleValues.map((v) => redactKeyedValue(c.name, v)) })) }))
  if (opts.json === true) {
    const text = displaySafeJson({
      ...result,
      sheetName: fenceFileFieldIfMatched(result.sheetName),
      columns: result.columns.map((c) => ({ ...c, name: fenceFileFieldIfMatched(c.name), sampleValues: c.sampleValues.map(fenceFileFieldIfMatched) })),
    })
    out(text)
    recordXlsxStat('xlsx_columns', file, text)
  } else {
    const text = guardAndFenceFileText(formatXlsxColumns(result), 'xlsx-columns')
    out(text)
    recordXlsxStat('xlsx_columns', file, text)
  }
}

export async function cmdXlsxRange(file: string, opts: { sheet?: string; range: string; formulas?: boolean }): Promise<void> {
  assertReadAllowed(file)
  // The names are the sheet's own first row: the range's first row when it starts there, else that row read over the same columns, from the same read of the workbook.
  const ends = /^\$?([A-Za-z]+)\$?(\d+)(?::\$?([A-Za-z]+)\$?\d+)?$/.exec(opts.range.trim())
  const formulas = opts.formulas === true
  const headerSpec = ends !== null && ends[2] !== '1' ? `${ends[1]}1:${ends[3] ?? ends[1]}1` : null
  const { read, headerRow } = headerSpec === null
    ? { read: await xlsxRangeSheet(file, opts.sheet, opts.range, formulas), headerRow: null }
    : await xlsxRangeSheetWithHeader(file, opts.sheet, opts.range, formulas, headerSpec)
  const names = ends === null ? [] : headerRow ?? read.rows[0] ?? []
  const result = withSettingsRead(() => ({ ...read, rows: read.rows.map((row, r) => row.map((cell, i) => (r === 0 && ends?.[2] === '1' ? cell : redactKeyedValue(names[i] ?? '', cell)))) }))
  const text = guardAndFenceFileText(formatXlsxRange(result), 'xlsx-range')
  out(text)
  recordXlsxStat('xlsx_range', file, text)
}

export async function cmdXlsxQuery(file: string, opts: { sheet?: string; columns?: string; where?: string[]; head?: string; json?: boolean; header?: boolean }): Promise<void> {
  assertReadAllowed(file)
  const columns = opts.columns ? parseColumnList(opts.columns) : undefined
  const wheres = parseWhereSpecs(opts.where)
  const sheet = await xlsxQuerySheet(file, opts.sheet, {
    ...(columns !== undefined ? { columns } : {}),
    ...(wheres !== undefined ? { wheres } : {}),
    ...(opts.head !== undefined ? { head: requireNonNegativeInt('--head', opts.head) } : {}),
    ...(opts.header === false ? { noHeader: true } : {}),
  })
  withSettingsRead(() => printXlsxQuery(file, opts, redactResultByColumn(sheet)))
}

function printXlsxQuery(file: string, opts: { where?: string[]; json?: boolean }, result: Awaited<ReturnType<typeof xlsxQuerySheet>>): void {
  if (opts.json === true) {
    // The header row is the sheet author's text as much as any cell, and it becomes every row's keys, so it goes through the same per-field fence once: a fence cannot wrap a key in place, so a flagged header's fenced form is the key.
    const keys = result.header.map((h) => fenceFileFieldIfMatched(h))
    const rowsJson = result.rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, fenceResultCell(r[i] ?? '')])))
    const headTruncated = result.rows.length < result.totalRows
    const capped = guardJsonRows(rowsJson)
    const text = displaySafeJson(
      {
        items: capped.items,
        truncated: capped.truncated || headTruncated,
        totalCount: result.totalRows,
        ...(result.totalRows === 0 && result.preFilterRows > 0 ? { filteredFromRows: result.preFilterRows } : {}),
      },
      0,
    )
    out(text)
    recordXlsxStat('xlsx_query', file, text)
  } else {
    const text = guardAndFenceFileText(formatCsvTable(result, (opts.where ?? []).map((w) => `--where ${w}`)), 'xlsx-query')
    out(text)
    recordXlsxStat('xlsx_query', file, text)
  }
}

export async function cmdPptxOutline(file: string, opts: { json?: boolean }): Promise<void> {
  assertReadAllowed(file)
  const slides = await pptxOutline(file)
  const text =
    opts.json === true
      ? displaySafeJson(slides.map((s) => ({ ...s, title: fenceFileFieldIfMatched(s.title) })))
      : guardAndFenceFileText(
          slides
            .map((s) => `${s.slide}. ${s.title || '(untitled)'}  [${s.bodyChars} body chars${s.hasNotes ? ', has notes' : ''}]`)
            .join('\n'),
          'pptx-outline',
        )
  out(text)
  recordDocStat('pptx_outline', file, text)
}

export async function cmdPptxSlide(file: string, opts: { slide: string; notes?: boolean }): Promise<void> {
  assertReadAllowed(file)
  const n = requireNonNegativeInt('--slide', opts.slide)
  const text = guardAndFenceFileText(await pptxSlideText(file, n, opts.notes === true), 'pptx-slide')
  out(text)
  recordDocStat('pptx_slide', file, text)
}

export async function cmdPptxNotes(file: string, opts: { slide?: string }): Promise<void> {
  assertReadAllowed(file)
  const n = opts.slide !== undefined ? requireNonNegativeInt('--slide', opts.slide) : undefined
  const text = await pptxNotesText(file, n)
  const printed = text.length > 0 ? guardAndFenceFileText(text, 'pptx-notes') : 'no speaker notes found'
  out(printed)
  recordDocStat('pptx_notes', file, printed)
}

export async function cmdPptxText(file: string, opts: { grep: string }): Promise<void> {
  assertReadAllowed(file)
  const matches = await pptxTextGrep(file, opts.grep)
  if (matches.length === 0) {
    out('no matches')
    return
  }
  const text = guardAndFenceFileText(matches.map((m) => `Slide ${m.slide}: ...${m.snippet}...`).join('\n'), 'pptx-text')
  out(text)
  recordDocStat('pptx_text', file, text)
}

export async function cmdDocxOutline(file: string, opts: { json?: boolean }): Promise<void> {
  assertReadAllowed(file)
  const headings = await docxOutline(file)
  if (headings.length === 0) {
    if (opts.json === true) {
      out(displaySafeJson([]))
    } else {
      out('no headings found (try docx-text for full body text)')
    }
    return
  }
  const text =
    opts.json === true
      ? displaySafeJson(headings.map((h) => ({ ...h, text: fenceFileFieldIfMatched(h.text) })))
      : guardAndFenceFileText(headings.map((h) => `${'  '.repeat(h.level - 1)}${h.text}`).join('\n'), 'docx-outline')
  out(text)
  recordDocStat('docx_outline', file, text)
}

export async function cmdDocxTables(file: string, opts: { table?: string; json?: boolean }): Promise<void> {
  assertReadAllowed(file)
  const tableIdx = opts.table !== undefined ? requirePositiveInt('--table', opts.table) : undefined
  // The first row of a table is its header; every cell below it is judged with the header above it.
  const found = await docxTables(file)
  const tables = withSettingsRead(() => found.map((t) => ({ ...t, rows: t.rows.map((row, r) => (r === 0 ? row : row.map((cell, i) => redactKeyedValue(t.rows[0]?.[i] ?? '', cell)))) })))
  if (tables.length === 0) {
    if (opts.json === true) {
      out(displaySafeJson([]))
    } else {
      out('no tables found in document')
    }
    return
  }

  const selected = tableIdx !== undefined
    ? tables.filter((t) => t.tableIndex === tableIdx)
    : tables

  if (selected.length === 0) {
    throw new CliError(`table ${tableIdx} not found (document has ${tables.length} table${tables.length === 1 ? '' : 's'})`)
  }

  if (opts.json === true) {
    const fenced = selected.map((t) => ({ ...t, rows: t.rows.map((r) => r.map(fenceFileFieldIfMatched)) }))
    const text = displaySafeJson(tableIdx !== undefined ? fenced[0] : fenced)
    out(text)
    recordDocStat('docx_tables', file, text)
    return
  }

  const text = guardAndFenceFileText(formatDocxTables(tables, tableIdx !== undefined ? { tableIndex: tableIdx } : undefined), 'docx-tables')
  out(text)
  recordDocStat('docx_tables', file, text)
}

export async function cmdDocxText(
  file: string,
  opts: { head?: string; tail?: string; grep?: string; section?: string; maxMatches?: string; full?: boolean; lines?: string },
): Promise<void> {
  assertReadAllowed(file)
  const text = redactSecrets(await docxText(file, { markdownHeadings: true, noteLeftOut: true })).text
  const printed = _applyFiltersAndPrint(text, opts, true, UNTRUSTED_FILE_TAG)
  recordDocStat('docx_text', file, printed)
}

const NO_CUES_FOUND = 'no cues found (not a valid .vtt/.srt file?)'

export function cmdTranscriptOutline(file: string, opts: { json?: boolean }): void {
  assertReadAllowed(file)
  const cues = readTranscript(file)
  if (cues.length === 0) {
    if (opts.json === true) {
      out(displaySafeJson({ durationSeconds: 0, speakers: [], markers: [] }))
    } else {
      out(NO_CUES_FOUND)
    }
    return
  }
  const outline = buildTranscriptOutline(cues)
  let text: string
  if (opts.json === true) {
    text = displaySafeJson(fenceJsonStrings(outline, redactFileField))
  } else {
    const lines = [`Duration: ${formatTimestamp(outline.durationSeconds)}  (${cues.length} cues)`]
    if (outline.speakers.length > 0) {
      lines.push('', 'Speakers:', ...outline.speakers.map((s) => `  ${displaySafeText(s.name)}  (${s.cueCount} cues)`))
    }
    lines.push('', 'Markers:', ...outline.markers.map((m) => `  [${m.timestamp}] ${displaySafeText(m.preview)}`))
    text = guardAndFenceFileText(lines.join('\n'), 'transcript-outline')
  }
  out(text)
  recordDocStat('transcript_outline', file, text)
}

export function cmdTranscript(file: string, opts: { speaker?: string; from?: string; to?: string; grep?: string }): void {
  assertReadAllowed(file)
  const cues = readTranscript(file)
  if (cues.length === 0) {
    // A file with no cue at all is no transcript, which a filter that matched nothing is not: say so in the outline's words and fail.
    out(NO_CUES_FOUND)
    process.exitCode = 1
    return
  }
  const sliceOpts = parseSliceOptions(opts)
  const sliced = sliceTranscript(cues, sliceOpts)
  if (sliced.length === 0) {
    out('no cues match')
    return
  }
  const text = guardAndFenceFileText(formatCues(sliced), 'transcript')
  out(text)
  recordDocStat('transcript', file, text)
}
