import * as path from 'node:path'
import { withSettingsRead } from './config.js'

import { parse as parseToml, TomlError } from 'smol-toml'

import {
  ArchiveDependencyMissingError,
  extractZipEntry,
  formatZipList,
  listZipEntries,
  listZipEntriesCapped,
  type ZipEntry,
  ZIP_LISTING_CUT_NOTE,
} from './archive_query.js'
import {
  coverageReportHoldsFile,
  filterCoverageGapsByFile,
  formatCoverageGaps,
  coverageReportNamesNoFile,
  parseCoverageReport,
} from './coverage_query.js'
import { exportsAreRead, extractExportNames, extractImports, importsAreRead, importsExtensionFor, unreadLanguageNotice } from './import_export_extract.js'
import { querySymbols } from './index_reader.js'
import { findActiveCopilotSessionDatabasePath } from './copilot_waste.js'
import { getNote, isNoteStale, listNotes, WHOLE_FILE_NOTE_SYMBOL } from './notes.js'
import type { SymbolEntry } from './parser_types.js'
import { displaySafeJson, displaySafeText, toDisplayPath } from './paths.js'
import { resolveSpecPath } from './spec_path.js'
import { largeIntegerFor, parseJsonOrJsonc } from './jsonc_text.js'
import { getDisplayRoot, resolveProjectRoot } from './project.js'
import { parseYamlDocument, parseYamlDocumentAsWritten, parseYamlDocumentKeepingIntegers } from './read_structured_data.js'
import { DELETED_TAG, emitGuarded, fileExists, fileIsGone, guardJsonRows, healStaleIndex, isValidUtf8, readFileBytes, readFileText, recordReadStat, resolveAgainstProjectRoot, resolveBody, sinkGoneRows, sumFileSizes, healStaleResultFiles, STALE_CHECK_FILE_CAP, warnIfFilesStale } from './read_commands.js'
import { capListField, fenceResultCell, guardAndFenceFileText, maskRowsTheCapCanKeep, redactKeyedValue, redactReadJson, redactReadText, WITHHELD_PLACEHOLDER } from './fence_cap.js'
import { didYouMeanLines, rankSimilarNames } from './read_suggest.js'
import { emit, emitErr } from './emit.js'
import { assertReadAllowed } from './read_deny.js'
import { deniedFileFilter, fileConfinementRefusal } from './read_spec.js'
import { listSections } from './section_reader.js'
import { compareBinary, FirstRows, forEachSymbol, type SymbolHead, type SymbolScanScope } from './symbol_scan.js'
import {
  formatSqliteCell,
  formatSqliteQueryTable,
  formatSqliteSchema,
  formatSqliteTables,
  getSqliteSchema,
  getSqliteTables,
  runReadOnlySqliteQuery,
} from './sqlite_query.js'
import { recordStat } from './stats.js'
import {
  compileGrepMatcher,
  escapeRegExp,
  extractErrorMessage,
  PER_FILE_COUNTERFACTUAL_CEILING,
  requireNonNegativeStrictInt,
} from './util.js'
import { deliveredOutputBytes } from './delivery_cap.js'
import { grepFilteredToEmptyNotice } from './filter_notice.js'
import { fenceFileFieldIfMatched, fenceJsonStrings } from './untrusted_fence.js'
import { ZipInputTooLargeError, ZipOutputTooLargeError } from './zip_bounds.js'
import { CliError, formatCommandError } from './command_error.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'
import { couldNotReadError } from './could_not_read.js'
import { sourceLines } from './source_lines.js'

export interface ZipListCliOptions {
  file: string
  json?: boolean
}

const BINARY_ENTRY_ELIDED = '[binary content elided by token-goat]'

function archiveReadFailure(err: unknown, file: string): string {
  if (err instanceof ArchiveDependencyMissingError || err instanceof ZipOutputTooLargeError) return err.message
  return `Failed to read archive (not a valid zip-format file): ${echoedValue(file)}`
}

export async function runZipList(opts: ZipListCliOptions): Promise<number> {
  let data: Buffer | null
  try {
    data = readFileBytes(opts.file)
  } catch (err) {
    if (err instanceof ZipInputTooLargeError) {
      emitErr(formatCommandError(err.message))
      return 1
    }
    throw err
  }
  if (data === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  let entries: ZipEntry[]
  let cut: boolean
  try {
    const listing = await listZipEntriesCapped(data)
    entries = listing.entries
    cut = listing.truncated
  } catch (err) {
    emitErr(formatCommandError(archiveReadFailure(err, opts.file)))
    return 1
  }

  const fullSourceBytes = sumFileSizes([opts.file])
  if (opts.json === true) {
    const jsonText = displaySafeJson(entries.map((e) => ({ ...e, path: fenceFileFieldIfMatched(e.path) })), 0)
    emit(jsonText)
    if (cut) emitErr(ZIP_LISTING_CUT_NOTE)
    recordReadStat('zip_list', fullSourceBytes, jsonText, opts.file)
  } else {
    // The note leads the listing: an output cap on a long listing cuts from the end, and the note must survive it.
    const listed = formatZipList(entries)
    const text = guardAndFenceFileText(cut ? ZIP_LISTING_CUT_NOTE + '\n' + listed : listed, 'zip-list')
    emit(text)
    recordReadStat('zip_list', fullSourceBytes, text, opts.file)
  }
  return 0
}

export interface ZipReadCliOptions {
  file: string
  entry: string
  json?: boolean
}

export async function runZipRead(opts: ZipReadCliOptions): Promise<number> {
  let data: Buffer | null
  try {
    data = readFileBytes(opts.file)
  } catch (err) {
    if (err instanceof ZipInputTooLargeError) {
      emitErr(formatCommandError(err.message))
      return 1
    }
    throw err
  }
  if (data === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  let entries: ZipEntry[]
  let content: Uint8Array | undefined
  try {
    entries = await listZipEntries(data)
    content = await extractZipEntry(data, opts.entry)
  } catch (err) {
    emitErr(formatCommandError(archiveReadFailure(err, opts.file)))
    return 1
  }

  const matchedEntry = entries.find((e) => e.path === opts.entry)
  if (matchedEntry?.isDirectory === true) {
    emitErr(formatCommandError(`Entry ${echoedValue(opts.entry)} is a directory, not a file, in ${echoedValue(opts.file)}`))
    return 1
  }

  if (content === undefined) {
    const messages = [`Entry ${echoedValue(opts.entry)} not found in ${echoedValue(opts.file)}`]
    const closes = rankSimilarNames(entries.map((e) => e.path), opts.entry)
    if (closes.length > 0) messages.push(...didYouMeanLines(closes))
    else if (entries.length > 0) messages.push(`Try: token-goat zip-list ${quotedArg(opts.file)}`)
    emitErr(formatCommandError(new CliError(messages)))
    return 1
  }

  const buf = Buffer.from(content)
  // The binary placeholder is token-goat's own words, so it stays outside the fence: inside, its marker would be escaped as payload.
  const text = isValidUtf8(buf) ? buf.toString('utf-8') : null
  const fullSourceBytes = sumFileSizes([opts.file])

  if (opts.json === true) {
    const jsonText = displaySafeJson({ path: opts.entry, text: text === null ? BINARY_ENTRY_ELIDED : fenceFileFieldIfMatched(text) }, 0)
    emit(jsonText)
    recordReadStat('zip_read', fullSourceBytes, jsonText, opts.entry)
  } else {
    const printed = text === null ? BINARY_ENTRY_ELIDED : guardAndFenceFileText(text, 'zip-read')
    emit(printed)
    recordReadStat('zip_read', fullSourceBytes, printed, opts.entry)
  }
  return 0
}

export interface SqliteSchemaCliOptions {
  file: string
  json?: boolean
}

export function runSqliteSchema(opts: SqliteSchemaCliOptions): number {
  try {
    const schema = getSqliteSchema(opts.file)
    const fullSourceBytes = sumFileSizes([opts.file])
    if (opts.json === true) {
      const jsonText = capListField(schema, 'tables', (o, field) => displaySafeJson(fenceJsonStrings(o, field), 0))
      emit(jsonText)
      recordReadStat('sqlite_schema', fullSourceBytes, jsonText, opts.file)
    } else {
      const text = guardAndFenceFileText(formatSqliteSchema(schema), 'sqlite-schema')
      emit(text)
      recordReadStat('sqlite_schema', fullSourceBytes, text, opts.file)
    }
    return 0
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }
}

export interface SqliteTablesCliOptions {
  file: string
  json?: boolean
}

export function runSqliteTables(opts: SqliteTablesCliOptions): number {
  try {
    const tables = getSqliteTables(opts.file)
    const fullSourceBytes = sumFileSizes([opts.file])
    if (opts.json === true) {
      // A bare array has no room to say it was cut, so a cut listing becomes the {items, truncated, totalCount} envelope every other capped --json listing uses; an uncut one stays the array it always was. The cap is measured on the text as printed, envelope included.
      const jsonText = capListField({ items: tables }, 'items', (o, field) => displaySafeJson(fenceJsonStrings(o.truncated === true ? o : o.items, field), 0))
      if (jsonText.startsWith('{')) {
        const cut = JSON.parse(jsonText) as { items: unknown[]; totalCount: number }
        emitErr(`token-goat: sqlite-tables --json shows ${cut.items.length} of ${cut.totalCount} tables, the most that fit overflow_guard.max_tokens; list fewer with sqlite-query.`)
      }
      emit(jsonText)
      recordReadStat('sqlite_tables', fullSourceBytes, jsonText, opts.file)
    } else {
      const text = guardAndFenceFileText(formatSqliteTables(tables), 'sqlite-tables')
      emit(text)
      recordReadStat('sqlite_tables', fullSourceBytes, text, opts.file)
    }
    return 0
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }
}

export interface SqliteQueryCliOptions {
  file: string
  sql: string
  head?: string
  json?: boolean
}

// The cut-free answer is the baseline a booking compares with: what the host would have shown of it, never more than one file's ceiling.
function cutAnswerBytes(text: string): number {
  return Math.min(deliveredOutputBytes(Buffer.byteLength(text, 'utf8')), PER_FILE_COUNTERFACTUAL_CEILING)
}

export function runSqliteQuery(opts: SqliteQueryCliOptions): number {
  return withSettingsRead(() => runSqliteQueryPinned(opts))
}

function runSqliteQueryPinned(opts: SqliteQueryCliOptions): number {
  let head: number | undefined
  try {
    head = opts.head !== undefined ? requireNonNegativeStrictInt('--head', opts.head) : undefined
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }

  try {
    const databasePath = opts.file.toLowerCase() === 'session'
      ? findActiveCopilotSessionDatabasePath()
      : opts.file
    if (databasePath === null) {
      throw new Error('No active Copilot session SQLite database was found')
    }

    // The --json object reports the true row count, which a read that stops one row past --head cannot know, so only the table form stops early.
    const read = runReadOnlySqliteQuery(databasePath, opts.sql, head === undefined || opts.json === true ? {} : { limit: head })
    // Each string cell is judged with its column name, so a plain value under `password` is hidden as csv-query hides it.
    const masking = maskRowsTheCapCanKeep(
      read.rows,
      (row) => Object.fromEntries(Object.entries(row).map(([column, cell]) => [column, typeof cell === 'string' ? redactKeyedValue(column, cell) : cell])),
      (row) => Object.fromEntries(Object.entries(row).map(([column, cell]) => [column, typeof cell === 'string' ? WITHHELD_PLACEHOLDER : cell])),
      (row) => Object.values(row).reduce<number>((sum, cell) => sum + (typeof cell === 'string' ? cell.length : 0) + 1, 1),
    )
    const result = { ...read, rows: masking.rows }
    const totalCount = result.rows.length
    const headTruncated = head !== undefined && result.rows.length > head
    const rows = head !== undefined ? result.rows.slice(0, head) : result.rows

    if (opts.json === true) {
      // A row past the ones masked is withheld whole and cut by the cap, so it is not fenced key by key; a blob prints as its size, as in the table form.
      const blobsAsText = (row: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(row).map(([column, cell]) => [column, cell instanceof Uint8Array ? formatSqliteCell(cell) : cell]))
      const capped = guardJsonRows(rows.map((r, i) => (i < masking.masked ? fenceJsonStrings(blobsAsText(r), fenceResultCell) : blobsAsText(r))))
      const jsonText = displaySafeJson({
        columns: result.columns.map(fenceFileFieldIfMatched),
        items: capped.items,
        truncated: capped.truncated || headTruncated || result.rowCapped || result.byteCapped === true,
        totalCount,
        rowCapped: result.rowCapped,
      }, 0)
      emit(jsonText)
      const uncappedFull = guardJsonRows(result.rows.map(blobsAsText))
      const baselineJsonText = displaySafeJson({
        columns: result.columns,
        items: uncappedFull.items,
        truncated: uncappedFull.truncated || result.rowCapped,
        totalCount,
        rowCapped: result.rowCapped,
      }, 0)
      recordReadStat('sqlite_query', cutAnswerBytes(baselineJsonText), jsonText, opts.file)
    } else {
      const text = guardAndFenceFileText(formatSqliteQueryTable({ ...result, rows }, { headTruncated }), 'sqlite-query')
      emit(text)
      const baselineText = formatSqliteQueryTable({ ...result, rows: result.rows }, { headTruncated: false })
      recordReadStat('sqlite_query', cutAnswerBytes(baselineText), text, opts.file)
    }
    return 0
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }
}

export interface CoverageReportGapsCliOptions {
  file: string
  fileFilter?: string
  json?: boolean
}

export function runCoverageReportGaps(opts: CoverageReportGapsCliOptions): number {
  const text = readFileText(opts.file)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  let report: ReturnType<typeof parseCoverageReport>
  try {
    report = parseCoverageReport(text)
  } catch (e) {
    emitErr(formatCommandError(new CliError([`Failed to parse coverage report (not valid LCOV or Istanbul JSON): ${opts.file}`, extractErrorMessage(e)])))
    return 1
  }

  const refusal = coverageReportNamesNoFile(report)
    ? new CliError([`The coverage report names no file: ${opts.file}`, 'Nothing was measured, so this is not 100% coverage. Check that the run wrote its SF: lines (LCOV) or keys (Istanbul JSON).'])
    : opts.fileFilter !== undefined && !coverageReportHoldsFile(report, opts.fileFilter)
      ? new CliError([`${opts.fileFilter} is not in the report: ${opts.file}`, 'Check the path against the SF: lines (LCOV) or the keys (Istanbul JSON) of the report.'])
      : null
  if (refusal !== null) {
    emitErr(formatCommandError(refusal))
    return 1
  }
  const scoped = opts.fileFilter !== undefined ? filterCoverageGapsByFile(report, opts.fileFilter) : report
  const fullSourceBytes = sumFileSizes([opts.file])
  if (opts.json === true) {
    const jsonText = redactReadJson(scoped, 0)
    emit(jsonText)
    recordReadStat('coverage_report_gaps', fullSourceBytes, jsonText, opts.file)
  } else {
    const text = formatCoverageGaps(scoped)
    emitGuarded(text, 'coverage-report-gaps')
    recordReadStat('coverage_report_gaps', fullSourceBytes, text, opts.file)
  }
  return 0
}

/** A marker starts a comment after white space; a git config file also cuts at a marker with none before it. A marker with nothing before it (`color=#ff0000`, the white space after the equals sign already taken) is a comment only when white space or the end follows it. */
function stripInlineComment(s: string, markerNeedsSpace: boolean): string {
  let inQuote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inQuote !== null) {
      if (ch === '\\' && i + 1 < s.length) {
        i++
        continue
      }
      if (ch === inQuote) inQuote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch
      continue
    }
    if (ch === '#' || ch === ';') {
      if (!markerNeedsSpace) return s.slice(0, i)
      const after = s[i + 1]
      if (i === 0 ? after === undefined || /\s/.test(after) : /\s/.test(s[i - 1] ?? '')) return s.slice(0, i)
    }
  }
  return s
}

function stripPairedQuotes(s: string): string {
  if (s.length >= 2) {
    const first = s[0]
    const last = s[s.length - 1]
    if ((first === '"' || first === "'") && first === last) {
      return s.slice(1, -1)
    }
  }
  return s
}

/** The printable value of `key` in YAML `text`: a scalar as the file spells it, a mapping or sequence as JSON, `null` for a key with no value; null when the document lacks the key, undefined when the text is not valid YAML. */
function lookupYaml(text: string, key: string): string | null | undefined {
  let typed: unknown
  let written: unknown
  try {
    typed = parseYamlDocument(text)
    written = parseYamlDocumentAsWritten(text)
  } catch {
    return undefined
  }
  const parts = key.split('.').map((name) => ({ name, joinable: true }))
  const found = resolveConfigKey(typed, parts)
  if (found === undefined) return null
  if (found === null) return 'null'
  if (typeof found === 'object' && !(found instanceof Date)) {
    // A table or list prints the digits of a long integer as the file wrote them, as yaml-query does.
    let kept: unknown
    try {
      kept = resolveConfigKey(parseYamlDocumentKeepingIntegers(text), parts)
    } catch {
      kept = undefined
    }
    return displaySafeJson(kept ?? found, 0)
  }
  const asWritten = resolveConfigKey(written, parts)
  return typeof asWritten === 'string' ? asWritten : String(found)
}

/** The text of each document of a YAML stream, split at the lines that are only `---`; empty when the text has no such line. */
function yamlDocumentTexts(text: string): string[] {
  const documents: string[][] = [[]]
  for (const line of sourceLines(text)) {
    if (/^---[ \t]*(?:#.*)?$/.test(line)) documents.push([])
    else documents[documents.length - 1]?.push(line)
  }
  return documents.length > 1 ? documents.map((lines) => lines.join('\n')).filter((doc) => doc.trim() !== '') : []
}

function extractFrontmatter(lines: readonly string[]): string[] | null {
  if (lines[0]?.trim() !== '---') return null
  let j = 1
  while (j < lines.length && lines[j]?.trim() !== '---') {
    j++
  }
  if (j >= lines.length) return null
  return lines.slice(1, j)
}

export interface ConfigGetOptions {
  file: string
  key: string
}

export function runConfigGet(opts: ConfigGetOptions): number {
  const text = readFileText(opts.file)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }
  // The value alone carries no name, and the key-anchored redaction patterns read a name and then a value.
  const leafKey = opts.key.split('.').at(-1) ?? opts.key

  const ext = path.extname(opts.file).toLowerCase()
  // A YAML file's `---` opens a document of its own, so only a file of another kind has frontmatter.
  const frontmatterLines = ext === '.yaml' || ext === '.yml' ? null : extractFrontmatter(sourceLines(text))
  if (frontmatterLines !== null) {
    const value = lookupYaml(frontmatterLines.join('\n'), opts.key)
    if (value === undefined) {
      emitErr(formatCommandError(`Failed to parse YAML frontmatter: ${echoedValue(opts.file)}`))
      return 1
    }
    if (value === null) {
      emitErr(formatCommandError(`Key ${echoedValue(opts.key)} not found in ${echoedValue(opts.file)}`))
      return 1
    }
    emitGuarded(redactKeyedValue(leafKey, value), 'config-get')
    return 0
  }

  if (ext === '.json' || ext === '.jsonc') {
    try {
      // A key holding a dot is one part, as in TOML and YAML, and an array element is still reached by its index.
      const parts = opts.key.split('.').map((name) => ({ name, joinable: true }))
      const obj = resolveConfigKey(parseJsonOrJsonc(text, { keepLargeIntegers: true }), parts, true)
      if (obj === undefined) {
        emitErr(formatCommandError(`Key ${echoedValue(opts.key)} not found in ${echoedValue(opts.file)}`))
        return 1
      }
      emitGuarded(redactReadJson(obj, 0, leafKey), 'config-get')
      return 0
    } catch {
      emitErr(formatCommandError(`Failed to parse JSON: ${echoedValue(opts.file)}`))
      return 1
    }
  }

  if (ext === '.yaml' || ext === '.yml') {
    let value = lookupYaml(text, opts.key)
    // A stream is an array of documents to the key lookup, so a key that is missing is looked for in each document in turn.
    if (value === null) {
      for (const document of yamlDocumentTexts(text)) {
        const found = lookupYaml(document, opts.key)
        if (typeof found === 'string') {
          value = found
          break
        }
      }
    }
    if (value === undefined) {
      emitErr(formatCommandError(`Failed to parse YAML: ${echoedValue(opts.file)}`))
      return 1
    }
    if (value === null) {
      emitErr(formatCommandError(`Key ${echoedValue(opts.key)} not found in ${echoedValue(opts.file)}`))
      return 1
    }
    emitGuarded(redactKeyedValue(leafKey, value), 'config-get')
    return 0
  }

  let tomlInvalid: TomlInvalid | null = null
  if (ext === '.toml') {
    const toml = lookupToml(text, opts.key)
    if (typeof toml === 'object' && toml !== null) tomlInvalid = toml
    else {
      if (toml === null) {
        emitErr(formatCommandError(`Key ${echoedValue(opts.key)} not found in ${echoedValue(opts.file)}`))
        return 1
      }
      emitGuarded(redactKeyedValue(leafKey, toml), 'config-get')
      return 0
    }
  }

  const flavour = flatKeyFlavour(opts.file)
  const lines = sourceLines(text)
  // A flat key such as `spring.datasource.url` is looked up whole first, since a .properties or .env file has no sections; the section split is the INI/TOML reading of the same dots.
  const keyParts = opts.key.split('.')
  const attempts = [{ section: '', leaf: opts.key }]
  if (keyParts.length > 1) attempts.push({ section: keyParts.slice(0, -1).join('.'), leaf: keyParts.at(-1) ?? opts.key })
  for (const attempt of attempts) {
    const value = lookupFlatKey(lines, attempt.section, attempt.leaf, flavour, ext === '.toml')
    if (value !== null) {
      // A TOML file that failed to parse reaches this line scan; a value it can only see the first line of must not print as if whole.
      if (ext === '.toml' && isTomlFragment(value)) {
        emitErr(formatCommandError(`Key ${echoedValue(opts.key)} in ${echoedValue(opts.file)} spans several lines and the file is not valid TOML, so it cannot be read whole`))
        return 1
      }
      emitGuarded(redactKeyedValue(leafKey, value), 'config-get')
      return 0
    }
  }

  const where = tomlInvalid?.line == null ? '' : ` (the parser stopped at line ${tomlInvalid.line})`
  const missing =
    tomlInvalid === null
      ? `Key ${echoedValue(opts.key)} not found in ${echoedValue(opts.file)}`
      : `${echoedValue(opts.file)} is not valid TOML${where}, so key ${echoedValue(opts.key)} could not be read from it`
  emitErr(formatCommandError(missing))
  return 1
}

/** True when a line-scanned TOML value is the opening of a multi-line array, inline table or string, or a lone quote. */
function isTomlFragment(v: string): boolean {
  if (v === '"' || v === "'" || v.startsWith('"""') || v.startsWith("'''")) return true
  return (v.startsWith('[') && !v.endsWith(']')) || (v.startsWith('{') && !v.endsWith('}'))
}

/** One part of a config-get TOML key path; `joinable` is false for a part only quoting could have produced, so it is never merged with a neighbour into one dotted key. */
interface TomlKeyPart {
  name: string
  joinable: boolean
}

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/

/** Split a config-get key the way TOML splits a dotted key, by handing `<key> = 0` and `<key> = 1` to the same parser: a "double" or 'single' quoted segment stays one part with its dots and escapes as TOML reads them, so `site."google.com"` names the quoted key even when a `[site.google]` table also matches the unquoted spelling. Two probe values are needed because key text such as `a = 0 #` carries a value and comments out the probe's; it reads the same under both probes only if it is a key and nothing more. A key that is not a valid TOML key falls back to a plain split on every dot. */
function splitTomlKeyPath(key: string): TomlKeyPart[] {
  const zero = tomlProbePath(key, 0)
  const one = tomlProbePath(key, 1)
  if (zero === null || one === null || JSON.stringify(zero) !== JSON.stringify(one)) return key.split('.').map((name) => ({ name, joinable: true }))
  return zero.map((name) => ({ name, joinable: TOML_BARE_KEY.test(name) }))
}

/** The key parts TOML reads from the line `<key> = <value>`, or null unless that line holds exactly one key path whose value is `value`. */
function tomlProbePath(key: string, value: number): string[] | null {
  const parts: string[] = []
  try {
    let node: unknown = parseToml(`${key} = ${value}`)
    while (typeof node === 'object' && node !== null && !Array.isArray(node)) {
      const keys = Object.keys(node)
      if (keys.length !== 1) return null
      const k = keys[0] as string
      parts.push(k)
      node = (node as Record<string, unknown>)[k]
    }
    return node === value && parts.length > 0 ? parts : null
  } catch {
    return null
  }
}

/** Resolve a dotted `key` against parsed TOML or YAML, trying longer runs of unquoted parts as one key so a quoted key containing a dot still resolves from its unquoted spelling; a quoted part is never merged with its neighbours. */
function resolveConfigKey(node: unknown, parts: readonly TomlKeyPart[], indexArrays = false): unknown {
  if (parts.length === 0) return node
  if (typeof node !== 'object' || node === null || (Array.isArray(node) && !indexArrays) || node instanceof Date) return undefined
  const table = node as Record<string, unknown>
  for (let n = 1; n <= parts.length; n++) {
    if (n > 1 && !((parts[0] as TomlKeyPart).joinable && (parts[n - 1] as TomlKeyPart).joinable)) break
    const head = parts.slice(0, n).map((p) => p.name).join('.')
    if (!Object.hasOwn(table, head)) continue
    const found = resolveConfigKey(table[head], parts.slice(n), indexArrays)
    if (found !== undefined) return found
  }
  return undefined
}

/** The form TOML writes a date, time or date-time in: the parser keeps the instant, so its milliseconds are trimmed back to the digits that matter (`07:32:00.000` is `07:32:00`, `.500` is `.5`). */
function tomlDateText(date: Date): string {
  const parts = /^([^.]*)\.(\d+)(Z|[+-]\d{2}:\d{2})?$/.exec(date.toISOString())
  if (parts === null) return date.toISOString()
  let fraction = parts[2] ?? ''
  while (fraction.endsWith('0')) fraction = fraction.slice(0, -1)
  return `${parts[1] ?? ''}${fraction === '' ? '' : `.${fraction}`}${parts[3] ?? ''}`
}

/** A parsed TOML value ready to print: a date as it is written, an integer too big for a JavaScript number as its digits. */
function printableToml(node: unknown): unknown {
  if (typeof node === 'bigint') return largeIntegerFor(node.toString()) ?? Number(node)
  if (node instanceof Date) return tomlDateText(node)
  if (Array.isArray(node)) return node.map(printableToml)
  if (typeof node === 'object' && node !== null) return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, printableToml(v)]))
  return node
}

/** Why a TOML file did not parse: the line the parser stopped at, or null when it names none. The parser's own message quotes file text, so only the number is kept. */
interface TomlInvalid {
  line: number | null
}

/** The printable value of `key` in TOML `text`: a string, null when the file parses but lacks the key, or the line a parse failure stopped at (the caller falls back to the line scan). */
function lookupToml(text: string, key: string): string | null | TomlInvalid {
  let doc: unknown
  try {
    doc = parseToml(text, { integersAsBigInt: 'asNeeded' })
  } catch (e) {
    return { line: e instanceof TomlError && Number.isInteger(e.line) ? e.line : null }
  }
  const found = resolveConfigKey(doc, splitTomlKeyPath(key))
  if (found === undefined) return null
  if (typeof found === 'string') return found
  if (found instanceof Date) return tomlDateText(found)
  if (typeof found === 'bigint') return found.toString()
  if (typeof found === 'object' && found !== null) return displaySafeJson(printableToml(found), 0)
  return String(found)
}

type FlatKeyFlavour = 'properties' | 'env' | 'ini' | 'gitconfig'

/** Which flat key/value dialect `file` is written in, by name. */
function flatKeyFlavour(file: string): FlatKeyFlavour {
  const base = (file.split(/[\\/]/).pop() ?? '').toLowerCase()
  if (base.endsWith('.properties')) return 'properties'
  if (/^\.env(?:\.|$)/.test(base) || base.endsWith('.env')) return 'env'
  const gitConfigNames = ['.gitconfig', 'gitconfig', '.gitmodules']
  if (gitConfigNames.includes(base) || (base === 'config' && file.split(/[\\/]/).slice(-2, -1)[0] === '.git')) return 'gitconfig'
  return 'ini'
}

/** The value of `leaf` inside INI section `section` ('' for the top of the file), or null. A .properties key ends at its first `=`, `:` or whitespace and has no inline comments (java.util.Properties#load); a .env line may lead with `export `; an INI/TOML key takes `=` only. */
function lookupFlatKey(lines: readonly string[], section: string, leaf: string, flavour: FlatKeyFlavour, arrayTables = false): string | null {
  const prefix = flavour === 'env' ? '(?:export[ \\t]+)?' : ''
  const separator = flavour === 'properties' ? '(?:[ \\t]*[=:][ \\t]*|[ \\t]+)' : '\\s*=\\s*'
  const lineRe = new RegExp(`^${prefix}${escapeRegExp(leaf)}${separator}(.*)$`)
  let currentSection = ''
  let last: string | null = null
  for (const line of flavour === 'properties' ? joinPropertiesContinuations(lines) : lines) {
    const trimmed = line.trim()
    const headerMatch = flavour === 'properties' ? null : /^\[([^\]\r\n]+)\]\s*(?:[;#].*)?$/.exec(trimmed)
    if (headerMatch) {
      currentSection = (headerMatch[1] ?? '').trim()
      continue
    }
    // A TOML `[[name]]` opens an array table; its keys belong to no table the scan can name, so the section becomes one no key path matches.
    if (arrayTables && /^\[\[[^\]\r\n]+\]\]\s*(?:#.*)?$/.test(trimmed)) {
      currentSection = trimmed
      continue
    }
    if (currentSection !== section) continue
    const m = lineRe.exec(trimmed)
    if (m === null) continue
    const raw = m[1] ?? ''
    const value = stripPairedQuotes((flavour === 'properties' ? raw : stripInlineComment(raw, flavour !== 'gitconfig')).trim())
    // java.util.Properties keeps the last value of a repeated key; the other flavours keep the first.
    if (flavour !== 'properties') return value
    last = value
  }
  return last
}

// A line whose last character is an odd run of backslashes continues on the next, whose leading whitespace is dropped; a comment line is never continued.
function joinPropertiesContinuations(lines: readonly string[]): string[] {
  const joined: string[] = []
  let pending: string | null = null
  for (const line of lines) {
    const text: string = pending === null ? line : line.trimStart()
    const comment = pending === null && /^[ \t]*[#!]/.test(text)
    const slashes = /\\*$/.exec(text)?.[0].length ?? 0
    if (!comment && slashes % 2 === 1) {
      pending = (pending ?? '') + text.slice(0, -1)
      continue
    }
    joined.push((pending ?? '') + text)
    pending = null
  }
  if (pending !== null) joined.push(pending)
  return joined
}

export interface ImportsExportsOptions {
  file: string
  json?: boolean
  projectRoot?: string
  grep?: string
  jsonSink?: (rows: unknown) => void // multi-file --json collects each file's rows instead of printing them
}

/** The files an `exports` or `imports` call names: the whole text when it is one file that exists (a name may hold a comma), otherwise each comma-separated part. */
function splitFileList(opts: ImportsExportsOptions): string[] {
  if (opts.file.includes(',') && fileExists(resolveAgainstProjectRoot(opts.file, opts.projectRoot))) return [opts.file]
  return opts.file.split(',').map((f) => f.trim()).filter(Boolean)
}

function runPerFileJson(files: string[], run: (file: string, sink: (rows: unknown) => void) => number): number {
  const docs: Record<string, unknown> = {}
  let anyOk = false
  for (const file of files) {
    let rows: unknown = []
    if (run(file, (value) => { rows = value }) === 0) {
      anyOk = true
      docs[file] = rows
    }
  }
  emit(displaySafeJson(docs))
  return anyOk ? 0 : 1
}

function runPerFileEmitting(files: string[], label: string, run: (file: string) => number): number {
  let anyOk = false
  files.forEach((file, i) => {
    if (i > 0) emit('')
    emit(`# ${label}: ${file}`)
    if (run(file) === 0) anyOk = true
  })
  return anyOk ? 0 : 1
}

export function runExports(opts: ImportsExportsOptions): number {
  const multiFiles = splitFileList(opts)
  if (multiFiles.length > 1 && opts.json === true) {
    return runPerFileJson(multiFiles, (file, sink) => runExports({ ...opts, file, jsonSink: sink }))
  }
  if (multiFiles.length > 1) return runPerFileEmitting(multiFiles, 'Exports', (file) => runExports({ ...opts, file }))

  const confined = fileConfinementRefusal('This file', opts.file, opts.projectRoot)
  if (confined !== null) {
    emitErr(formatCommandError(confined))
    return 1
  }

  const diskPath = resolveAgainstProjectRoot(opts.file, opts.projectRoot)
  const specPath = resolveSpecPath(diskPath)
  healStaleIndex(specPath)
  const symbols = querySymbols({ filePath: specPath, limit: -1 })
  warnIfFilesStale([specPath], 'exports')
  // The row that passed the export test stands for its name; a namesake the file also holds (a method `start` beside `export function start()`) is only the fallback for a name found in the text alone.
  const exportedRow = new Map<string, SymbolEntry>()
  const names: string[] = []
  const isEcmaScript = /^\.(?:[cm]?[jt]s|[jt]sx)$/.test(path.extname(opts.file).toLowerCase())
  // A JS or TS module exports through the `export` keyword or a CommonJS assignment; `public` and `exportCsv()` open a class member or a method, not an export.
  const exportPrefix = isEcmaScript ? /^(?:export(?=[\s{*])|exports\.|module\.exports\b)/ : /^(?:export|pub\b|public\b)/
  for (const s of symbols) {
    const body = s.body === '' ? resolveBody(s) : s.body
    if (exportPrefix.test(body.trimStart()) && !names.includes(s.name)) {
      names.push(s.name)
      exportedRow.set(s.name, s)
    }
  }
  const rowOf = (name: string): SymbolEntry | undefined => exportedRow.get(name) ?? symbols.find((s: SymbolEntry) => s.name === name)
  const kindOf = (name: string): string => rowOf(name)?.kind ?? 'export'
  const locOf = (name: string): { lineStart: number; lineEnd: number } | null => {
    const s = rowOf(name)
    return s === undefined ? null : { lineStart: s.lineStart, lineEnd: s.lineEnd }
  }
  const ext = path.extname(opts.file).toLowerCase()
  const text = readFileText(diskPath)
  if (text === null && symbols.length === 0) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }
  if (text !== null) {
    if (ext === '.go') {
      for (const s of symbols) if (/^[A-Z]/.test(s.name) && !names.includes(s.name)) names.push(s.name)
    }
    for (const n of extractExportNames(text, ext)) if (!names.includes(n)) names.push(n)
  }

  if (names.length === 0) {
    if (opts.jsonSink !== undefined) {
      opts.jsonSink([])
      return 0
    }
    if (opts.json === true) {
      emit(displaySafeJson([]))
      return 0
    }
    if (!exportsAreRead(text ?? '', opts.file)) {
      emit(displaySafeText(unreadLanguageNotice(opts.file)))
      return 0
    }
    emit(`No exported symbols found in ${echoedValue(opts.file)}`)
    return 0
  }

  const preFilterCount = names.length
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const filteredNames = matchesGrep !== undefined ? names.filter((n) => matchesGrep(redactReadText(n))) : names
  const fullSourceBytes = sumFileSizes([diskPath])

  if (filteredNames.length === 0) {
    if (opts.json === true) {
      const jsonText = displaySafeJson([])
      if (opts.jsonSink !== undefined) opts.jsonSink([])
      else emit(jsonText)
      recordReadStat('exports', fullSourceBytes, jsonText, opts.file)
      return 0
    }
    const textOut = grepFilteredToEmptyNotice(preFilterCount, opts.grep ?? '', 'exported symbol', 'exported symbols')
    emit(textOut)
    recordReadStat('exports', fullSourceBytes, textOut, opts.file)
    return 0
  }

  if (opts.json === true) {
    const rows = filteredNames.map((n) => {
      const loc = locOf(n)
      return { name: redactReadText(n), kind: kindOf(n), lineStart: loc?.lineStart ?? null, lineEnd: loc?.lineEnd ?? null }
    })
    const jsonText = displaySafeJson(rows)
    if (opts.jsonSink !== undefined) opts.jsonSink(rows)
    else emit(jsonText)
    recordReadStat('exports', fullSourceBytes, jsonText, opts.file)
    return 0
  }

  const outLines = filteredNames.map((n) => {
    const loc = locOf(n)
    const locSuffix = loc === null ? '' : ` (${loc.lineStart}-${loc.lineEnd})`
    return `${kindOf(n).padEnd(10)} ${displaySafeText(redactReadText(n))}${locSuffix}`
  })
  for (const line of outLines) {
    emit(line)
  }
  recordReadStat('exports', fullSourceBytes, outLines.join('\n'), opts.file)
  return 0
}

export function runImports(opts: ImportsExportsOptions): number {
  const multiFiles = splitFileList(opts)
  if (multiFiles.length > 1 && opts.json === true) {
    return runPerFileJson(multiFiles, (file, sink) => runImports({ ...opts, file, jsonSink: sink }))
  }
  if (multiFiles.length > 1) return runPerFileEmitting(multiFiles, 'Imports', (file) => runImports({ ...opts, file }))

  const diskPath = resolveAgainstProjectRoot(opts.file, opts.projectRoot)
  const text = readFileText(diskPath)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }
  const imports = extractImports(text, importsExtensionFor(opts.file)).map((line) => redactReadText(line))

  if (imports.length === 0) {
    if (opts.jsonSink !== undefined) {
      opts.jsonSink({ items: [], truncated: false, totalCount: 0 })
      return 0
    }
    if (opts.json === true) {
      emit(displaySafeJson({ items: [], truncated: false, totalCount: 0 }))
      return 0
    }
    if (!importsAreRead(text, opts.file)) {
      emit(displaySafeText(unreadLanguageNotice(opts.file)))
      return 0
    }
    emit(`No imports found in ${echoedValue(opts.file)}`)
    return 0
  }

  const preFilterCount = imports.length
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const filteredImports = matchesGrep !== undefined ? imports.filter((i) => matchesGrep(i)) : imports
  const fullSourceBytes = sumFileSizes([diskPath])

  if (filteredImports.length === 0) {
    if (opts.json === true) {
      const doc = { items: [], truncated: false, totalCount: 0 }
      const jsonText = displaySafeJson(doc)
      if (opts.jsonSink !== undefined) opts.jsonSink(doc)
      else emit(jsonText)
      recordReadStat('imports', fullSourceBytes, jsonText, opts.file)
      return 0
    }
    const text2 = grepFilteredToEmptyNotice(preFilterCount, opts.grep ?? '', 'import', 'imports')
    emit(text2)
    recordReadStat('imports', fullSourceBytes, text2, opts.file)
    return 0
  }

  if (opts.json === true) {
    const capped = guardJsonRows(filteredImports)
    const doc = { items: capped.items, truncated: capped.truncated, totalCount: capped.totalCount }
    const jsonText = displaySafeJson(doc)
    if (opts.jsonSink !== undefined) opts.jsonSink(doc)
    else emit(jsonText)
    recordReadStat('imports', fullSourceBytes, jsonText, opts.file)
    return 0
  }

  const outLines = filteredImports.map((imp) => `import  ${imp}`)
  for (const line of outLines) {
    emit(line)
  }
  recordReadStat('imports', fullSourceBytes, outLines.join('\n'), opts.file)
  return 0
}

/** Collect assistant text in order from a Claude Code / subagent JSONL transcript. Each line is one JSON record; keep `type:"assistant"` records and pull their `message.content[]` text blocks (or a plain-string `content`), joined in order. Malformed lines, non-assistant records, and non-text blocks (thinking, tool_use, tool_result) are skipped. Returns the joined text, or '' when nothing matches, which keeps `--transcript` harmless on a file that is not a transcript. */
export function extractTranscriptText(jsonl: string): string {
  const collected: string[] = []
  for (const rawLine of jsonl.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof obj !== 'object' || obj === null) continue
    const rec = obj as Record<string, unknown>
    if (rec['type'] !== 'assistant') continue
    const msg = rec['message']
    if (typeof msg !== 'object' || msg === null) continue
    const content = (msg as Record<string, unknown>)['content']
    if (typeof content === 'string') {
      if (content.length > 0) collected.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue
      const b = block as Record<string, unknown>
      if (b['type'] === 'text' && typeof b['text'] === 'string' && b['text'].length > 0) {
        collected.push(b['text'])
      }
    }
  }
  return collected.join('\n')
}

export interface NoteGetOptions {
  file: string
  symbol?: string
  json?: boolean
  projectRoot?: string
}

export function runNoteGet(opts: NoteGetOptions): { text: string; code: number } {
  const resolvedPath = resolveSpecPath(opts.file, opts.projectRoot ?? process.cwd())
  healStaleIndex(resolvedPath)
  const symbol = opts.symbol ?? WHOLE_FILE_NOTE_SYMBOL
  const note = getNote(resolvedPath, symbol)
  if (note === null) {
    const where = opts.symbol !== undefined ? ` for symbol ${echoedValue(opts.symbol)}` : ' (whole-file note)'
    return { text: `No note found for ${echoedValue(opts.file)}${where}`, code: 1 }
  }

  const stale = isNoteStale(note)
  if (opts.json === true) {
    const payload = {
      filePath: note.filePath,
      symbol: note.symbol === WHOLE_FILE_NOTE_SYMBOL ? null : note.symbol,
      content: note.content,
      stale,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    }
    const text = displaySafeJson(payload)
    recordStat('note_read')
    return { text, code: 0 }
  }

  const target = note.symbol === WHOLE_FILE_NOTE_SYMBOL ? opts.file : `${opts.file}::${note.symbol}`
  const staleTag = stale ? ' [STALE — code changed since this note was written]' : ''
  const text = `# note — ${target}${staleTag}\n${note.content}`
  recordStat('note_read')
  return { text, code: 0 }
}

export interface NoteListOptions {
  staleOnly?: boolean
  json?: boolean
}

export function runNoteList(opts: NoteListOptions = {}): { text: string; code: number } {
  const notes = listNotes()
  // Staleness is judged from the index rows, so a note's file edited since is refreshed first, as `note get` does for the one it opens.
  const { unchecked } = healStaleResultFiles(notes.map((n) => n.filePath), STALE_CHECK_FILE_CAP, { indexNeverIndexed: true })
  const notChecked = notes.filter((n) => unchecked.has(n.filePath)).length
  const notCheckedLine = notChecked === 0 ? '' : notCheckedNotice(notChecked, unchecked)
  const withStale = notes.map((note) => ({ note, stale: isNoteStale(note) }))
  const filtered = opts.staleOnly === true ? withStale.filter((n) => n.stale) : withStale

  if (opts.json === true) {
    const items = filtered.map(({ note, stale }) => ({
      filePath: note.filePath,
      symbol: note.symbol === WHOLE_FILE_NOTE_SYMBOL ? null : note.symbol,
      stale,
      updatedAt: note.updatedAt,
    }))
    recordStat('note_list')
    if (notCheckedLine !== '') emitErr(notCheckedLine)
    return { text: displaySafeJson(items), code: 0 }
  }

  recordStat('note_list')
  if (filtered.length === 0) {
    if (opts.staleOnly === true && withStale.length > 0) {
      const noun = withStale.length === 1 ? 'note' : 'notes'
      const recorded = notChecked === 0 ? `${withStale.length} ${noun} recorded, none stale` : `${withStale.length} ${noun} recorded`
      return { text: [`No stale notes (${recorded}).`, notCheckedLine].filter((l) => l !== '').join('\n'), code: 0 }
    }
    return { text: opts.staleOnly === true ? 'No stale notes.' : 'No notes recorded.', code: 0 }
  }
  const noteListDisplayRoot = getDisplayRoot()
  const lines = filtered.map(({ note, stale }) => {
    const displayFile = toDisplayPath(noteListDisplayRoot, note.filePath)
    const target = note.symbol === WHOLE_FILE_NOTE_SYMBOL ? displayFile : `${displayFile}::${note.symbol}`
    return `${stale ? '[STALE] ' : ''}${target}`
  })
  return { text: [...lines, ...(notCheckedLine === '' ? [] : [notCheckedLine])].join('\n'), code: 0 }
}

/** The line that says how many notes `note-list` left unjudged because their files lay past the check cap, with the one command that brings those files' rows up to date, as typed. */
function notCheckedNotice(notes: number, files: ReadonlySet<string>): string {
  const root = getDisplayRoot() ?? path.dirname([...files][0] as string)
  const noun = notes === 1 ? 'note was' : 'notes were'
  return `${notes} ${noun} not checked: the files lie past the ${STALE_CHECK_FILE_CAP}-file check limit. Check them with: token-goat index ${quotedArg(root)}`
}

/** The scan `find` and `locate` share: rows of a denied file are never offered, so never counted. */
function forEachAllowedSymbol(
  isAllowed: (filePath: string) => boolean,
  scope: SymbolScanScope,
  visit: (s: SymbolHead) => void,
): void {
  forEachSymbol(scope, (s: SymbolHead) => {
    if (isAllowed(s.filePath)) visit(s)
  })
}

export interface FindOptions {
  pattern: string
  limit?: number
  json?: boolean
}

export function runFind(opts: FindOptions): number {
  if (opts.limit !== undefined && opts.limit <= 0) {
    emitErr(formatCommandError(`--limit must be a positive number, got: ${echoedValue(String(opts.limit))}`))
    return 1
  }

  const rootDir = resolveProjectRoot({ project: process.cwd() })
  const patternLower = opts.pattern.toLowerCase()
  // Walk the whole scope rather than one capped page: the name test is a JS substring match with no SQL equivalent, so a cap applied ahead of it drops every match that sorted past it -- and that miss falls straight into the near-name branch below, which answers a symbol that IS indexed with a confident list of unrelated files. Direct matches need only file paths; unique names are retained only until a match appears or for the fuzzy fallback.
  const matchedFiles = new Set<string>()
  const allNames = new Set<string>()
  let hasSubstringMatch = false
  const isAllowed = deniedFileFilter()
  const scan = (): void => {
    matchedFiles.clear()
    allNames.clear()
    hasSubstringMatch = false
    forEachAllowedSymbol(isAllowed, { rootDir }, (s: SymbolHead) => {
      if (s.name.toLowerCase().includes(patternLower)) {
        if (!hasSubstringMatch) {
          allNames.clear()
          hasSubstringMatch = true
        }
        matchedFiles.add(s.filePath)
      } else if (!hasSubstringMatch) {
        allNames.add(s.name)
      }
    })
  }
  scan()
  // The names come from index rows, so the files they sit in are refreshed and the walk run again, as `locate` does: a renamed symbol must not be listed for a file that no longer has it.
  if (healStaleResultFiles([...matchedFiles]).healed) scan()
  warnIfFilesStale([...matchedFiles], 'find')

  let fuzzyNames: string[] = []
  // Files in index path order, as a walk in `file_path` order listed them first-seen; the scan itself visits them in folded-path order.
  let allFiles = [...matchedFiles].sort(compareBinary)
  if (matchedFiles.size === 0) {
    fuzzyNames = rankSimilarNames([...allNames], opts.pattern)
    if (fuzzyNames.length > 0) {
      // Grouped by name and emitted in ranked order, so the files listed for the closest name come first -- the same order the single-pass filter produced when every row was in hand at once.
      const byName = new Map<string, Set<string>>(fuzzyNames.map((n: string) => [n, new Set()]))
      forEachAllowedSymbol(isAllowed, { rootDir }, (s: SymbolHead) => { byName.get(s.name)?.add(s.filePath) })
      for (const n of fuzzyNames) for (const f of [...(byName.get(n) ?? [])].sort(compareBinary)) matchedFiles.add(f)
      allFiles = [...matchedFiles]
    }
  }
  const files = allFiles.slice(0, opts.limit ?? 50)
  const limitDropped = allFiles.length - files.length
  const truncated = limitDropped > 0

  if (files.length === 0) {
    emitErr(formatCommandError(`No indexed files match ${echoedValue(opts.pattern)}`))
    return 1
  }

  if (opts.json === true) {
    const fuzzyPayload = fuzzyNames.length > 0 ? { fuzzy: true, matchedNames: fuzzyNames } : {}
    emit(displaySafeJson({ files, truncated, totalCount: allFiles.length, ...fuzzyPayload }))
    return 0
  }

  if (fuzzyNames.length > 0) {
    emitErr(`No symbol name contains ${echoedValue(opts.pattern)}; showing files for the nearest indexed ${fuzzyNames.length === 1 ? 'name' : 'names'}: ${fuzzyNames.map(displaySafeText).join(', ')}`)
  }

  for (const f of files) {
    emit(displaySafeText(toDisplayPath(rootDir, f)))
  }

  if (limitDropped > 0) {
    emitErr(`Showing ${files.length} of ${allFiles.length} matching files; rerun with --limit ${allFiles.length} to see them all`)
  }

  return 0
}

export interface LocateOptions {
  spec: string
  file?: string
  limit?: number
  json?: boolean
  projectRoot?: string
}

export interface LocateHit {
  filePath: string
  name: string
  kind: string
  lineStart: number
  lineEnd: number
  span: string
  /** Present only when the hit's file is gone from disk, as on refs' JSON items. */
  deleted?: true
}

export function runLocate(opts: LocateOptions): number {
  if (opts.limit !== undefined && opts.limit <= 0) {
    emitErr(formatCommandError(`--limit must be a positive number, got: ${echoedValue(String(opts.limit))}`))
    return 1
  }

  const rootDir = opts.projectRoot ?? resolveProjectRoot({ project: process.cwd() })
  let targetSpec = opts.spec
  let targetFile = opts.file

  if (targetSpec.includes('::')) {
    const colonIdx = targetSpec.indexOf('::')
    targetFile = targetSpec.slice(0, colonIdx)
    targetSpec = targetSpec.slice(colonIdx + 2)
  }

  const scanOpts: SymbolScanScope = {}

  if (targetFile !== undefined) {
    // The same refusal `exports` gives a file that indexing.cross_project_symbols = false puts out of reach.
    const confined = fileConfinementRefusal('This file', targetFile, opts.projectRoot)
    if (confined !== null) {
      emitErr(formatCommandError(confined))
      return 1
    }
    scanOpts.filePath = resolveSpecPath(targetFile, rootDir)
    healStaleIndex(scanOpts.filePath)
  } else {
    scanOpts.rootDir = rootDir
  }

  const limit = opts.limit ?? 25
  const isAllowed = deniedFileFilter()
  const specLower = targetSpec.toLowerCase()
  // Walked in full rather than fetched as one capped page, for the reason runFind gives above: the name tests below are JS string matches with no SQL equivalent, and a cap ahead of them hides matches that sorted past it behind the near-name fallback. Exact matches are kept ahead of contains matches, and each list stops at `limit` because that is all `shown` can display -- the counts beside them stay exact, so the totals reported below still describe every match in the project rather than the rows held in memory.
  interface LocateScan { exact: FirstRows<SymbolHead>; exactCount: number; partial: FirstRows<SymbolHead>; partialCount: number; names: Set<string>; files: Set<string>; matchedFiles: Set<string> }
  const scan = (): LocateScan => {
    const found: LocateScan = { exact: new FirstRows(limit), exactCount: 0, partial: new FirstRows(limit), partialCount: 0, names: new Set(), files: new Set(), matchedFiles: new Set() }
    forEachAllowedSymbol(isAllowed, scanOpts, (s: SymbolHead) => {
      found.names.add(s.name)
      found.files.add(s.filePath)
      const nameLower = s.name.toLowerCase()
      if (nameLower === specLower) {
        found.exactCount++
        found.matchedFiles.add(s.filePath)
        found.exact.offer(s)
      } else if (nameLower.includes(specLower)) {
        found.partialCount++
        found.matchedFiles.add(s.filePath)
        found.partial.offer(s)
      }
    })
    return found
  }

  let found = scan()
  if (targetFile === undefined) {
    // The files of the matched rows, as `find` does; with no match the whole scan's list stays, since the near-name answer below comes from any of those rows.
    const heal = healStaleResultFiles([...(found.matchedFiles.size > 0 ? found.matchedFiles : found.files)])
    if (heal.healed) found = scan()
  }

  let matchCount = found.exactCount + found.partialCount
  let combined = [...found.exact.rows(), ...found.partial.rows()]
  let fuzzyNames: string[] = []
  if (matchCount === 0) {
    fuzzyNames = rankSimilarNames([...found.names], targetSpec)
    if (fuzzyNames.length > 0) {
      // Grouped by name and emitted in ranked order so the closest name's locations come first, matching the order a single pass over every row produced.
      const byName = new Map<string, FirstRows<SymbolHead>>(fuzzyNames.map((n: string) => [n, new FirstRows(limit)]))
      forEachAllowedSymbol(isAllowed, scanOpts, (s: SymbolHead) => {
        const bucket = byName.get(s.name)
        if (bucket === undefined) return
        matchCount++
        bucket.offer(s)
      })
      combined = fuzzyNames.flatMap((n: string) => byName.get(n)?.rows() ?? [])
    }
  }

  // Live rows first, as symbol and refs order them: a deleted checkout's rows outlive it for the missing-root grace and can sort ahead of the live copy.
  const shown = sinkGoneRows(combined, (s) => s.filePath).slice(0, limit)

  if (shown.length === 0) {
    emitErr(formatCommandError(`No landmark or symbol located for ${echoedValue(targetSpec)}`))
    return 1
  }

  // A span is only as current as the rows it came from: warn on stderr (both modes) and book the answer, as refs does for its result files.
  warnIfFilesStale(shown.map((s) => s.filePath), 'locate')

  const hits: LocateHit[] = shown.map((s: SymbolHead) => ({
    filePath: toDisplayPath(rootDir, s.filePath),
    name: s.name,
    kind: s.kind,
    lineStart: s.lineStart,
    lineEnd: s.lineEnd,
    span: `${s.lineStart}-${s.lineEnd}`,
    ...(fileIsGone(s.filePath) ? { deleted: true as const } : {}),
  }))

  if (opts.json === true) {
    emit(redactReadJson({
      items: hits,
      totalCount: matchCount,
      truncated: matchCount > limit,
      ...(fuzzyNames.length > 0 ? { fuzzy: true, matchedNames: fuzzyNames } : {}),
    }))
    return 0
  }

  if (fuzzyNames.length > 0) {
    emitErr(`No exact landmark for ${echoedValue(targetSpec)}; nearest matches: ${fuzzyNames.map((n) => displaySafeText(redactReadText(n))).join(', ')}`)
  }

  for (const hit of hits) {
    emit(redactReadText(`${displaySafeText(hit.filePath)}:${hit.span} [${displaySafeText(hit.kind)}] ${displaySafeText(hit.name)}${hit.deleted === true ? `  ${DELETED_TAG}` : ''}`))
  }

  if (matchCount > limit) {
    emitErr(`Showing ${limit} of ${matchCount} locations; rerun with --limit ${matchCount} to see them all`)
  }

  return 0
}

export interface ListSectionsOptions {
  file: string
  json?: boolean
  grep?: string
}

export function runListSections(opts: ListSectionsOptions): number {
  // The heading names are the file's own text: refuse a denied file as the plain section read does.
  assertReadAllowed(opts.file)
  const sections = listSections(opts.file)

  if (sections.length === 0) {
    if (!fileExists(opts.file)) {
      emitErr(formatCommandError(couldNotReadError(opts.file)))
      return 1
    }
    emitErr(formatCommandError(`No sections found in ${echoedValue(opts.file)}`))
    return 1
  }

  const preFilterCount = sections.length
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const totals = new Map<string, number>()
  for (const heading of sections) totals.set(heading, (totals.get(heading) ?? 0) + 1)
  const seen = new Map<string, number>()
  const labelled = sections.map((heading) => {
    const nth = (seen.get(heading) ?? 0) + 1
    seen.set(heading, nth)
    return (totals.get(heading) ?? 1) > 1 ? `${heading}#${nth}` : heading
  })
  const filtered =
    matchesGrep !== undefined
      ? labelled.filter((_, i) => matchesGrep(sections[i] ?? ''))
      : labelled

  if (filtered.length === 0) {
    if (opts.json === true) {
      emit(displaySafeJson({ items: [], truncated: false, totalCount: 0 }))
      return 0
    }
    emit(grepFilteredToEmptyNotice(preFilterCount, opts.grep ?? '', 'section', 'sections'))
    return 0
  }

  if (opts.json === true) {
    const capped = guardJsonRows(filtered)
    emit(displaySafeJson({ items: capped.items, truncated: capped.truncated, totalCount: capped.totalCount }))
    return 0
  }

  for (const heading of filtered) {
    emit(heading)
  }
  return 0
}
