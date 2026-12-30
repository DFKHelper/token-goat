import { randomBytes } from 'node:crypto'
import { loadConfig, withSettingsRead } from './config.js'
import * as fs from 'fs'
import { CORE_SCHEMA, FAILSAFE_SCHEMA, Schema, defineScalarTag, loadAll as loadAllYaml, mapTag, seqTag, type LoadOptions } from 'js-yaml'

import { formatCsvProfile, formatCsvTable, parseColumnList, parseWhereSpecs, profileCsv, queryCsv } from './csv_query.js'
import { displaySafeJson, displaySafeText } from './paths.js'
import {
  extractNodeText,
  formatHtmlOutline,
  htmlParseOptionsFor,
  lintHtml,
  outlineHtml,
  queryHtml,
  serializeHtmlNode,
} from './html_query.js'
import { UNTRUSTED_HTML_TAG } from './injection_scan.js'
import { formatJsonOutline, noMatchMessage, outlineJson, parseJsonPath, queryJson } from './json_query.js'
import { LargeInteger, largeIntegerFor, parseJsonOrJsonc, writtenNumberFor } from './jsonc_text.js'
import {
  findOperation,
  formatOperationDetail,
  formatOpenApiOutline,
  listOperations,
  externalPathItemRefs,
  openOperationToFit,
  operationLabel,
  parseOpenApiSpec,
  type OpenApiOperation,
  type OpenApiOperationRow,
} from './openapi_query.js'
import { decodeDataSource } from './encoding.js'
import { emitGuarded, guardJsonRows, readFileText, recordReadStat, sumFileSizes } from './read_commands.js'
import { capListField, fenceResultCell, guardAndFenceFileText, guardRedactAndFence, redactKeyedValue, redactKeyedValueUnder, redactReadJson, redactReadTree, redactResultByColumn, secretKeyOrEmpty } from './fence_cap.js'
import { didYouMeanLines, isDotPathSafeKey, rankSimilarNames } from './read_suggest.js'
import { CliError, formatCommandError } from './command_error.js'
import { emit, emitErr } from './emit.js'
import { headElidedNotice, traversalLimitNotice } from './query_notices.js'
import { fenceFieldIfMatched, fenceFileFieldIfMatched, fenceJsonStrings } from './untrusted_fence.js'
import { extractErrorMessage, PER_FILE_COUNTERFACTUAL_CEILING, requireNonNegativeStrictInt } from './util.js'
import {
  formatXmlOutline,
  outlineXml,
  queryXml,
  serializeXmlNode,
  tryDecodeEmbeddedXml,
  xmlNodeToJson,
  type XmlNode,
  type XmlOutlineSummary,
} from './xml_query.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'
import { estimateTokens } from './overflow_guard.js'
import { couldNotReadError } from './could_not_read.js'

/** {@link fenceFieldIfMatched} under the HTML tag, for one string of an html-query or html-outline `--json` envelope. */
function fenceHtmlFieldIfMatched(text: string): string {
  return fenceFieldIfMatched(text, UNTRUSTED_HTML_TAG)
}

export interface CsvQueryCliOptions {
  file: string
  columns?: string
  where?: string[]
  head?: string
  json?: boolean
  delimiter?: string
  noHeader?: boolean
}

export function runCsvQuery(opts: CsvQueryCliOptions): number {
  return withSettingsRead(() => runCsvQueryPinned(opts))
}

function runCsvQueryPinned(opts: CsvQueryCliOptions): number {
  const text = readFileText(opts.file, { decode: decodeDataSource })
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  const columns = opts.columns ? parseColumnList(opts.columns) : undefined

  let head: number | undefined
  try {
    head = opts.head !== undefined ? requireNonNegativeStrictInt('--head', opts.head) : undefined
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }

  try {
    const wheres = parseWhereSpecs(opts.where)
    const result = redactResultByColumn(queryCsv(text, {
      ...(columns !== undefined ? { columns } : {}),
      ...(wheres !== undefined ? { wheres } : {}),
      ...(head !== undefined ? { head } : {}),
      ...(opts.delimiter !== undefined ? { delimiter: opts.delimiter } : {}),
      ...(opts.noHeader === true ? { noHeader: true } : {}),
    }))
    if (result.header.length === 0) {
      emit(`No data rows found in ${displaySafeText(opts.file)}`)
      return 0
    }
    // The order filter read these cells as text, not numbers: the rows it kept or dropped for them are not a numeric answer.
    if (result.textCompared.length > 0) {
      emitErr(`note: ${result.textCompared.map((t) => `${t.count} non-empty ${t.count === 1 ? 'cell' : 'cells'} in column ${displaySafeText(t.column)}`).join(', ')} could not be read as numbers, so the filter compared ${result.textCompared.reduce((n, t) => n + t.count, 0) === 1 ? 'it' : 'them'} as text`)
    }
    const fullSourceBytes = sumFileSizes([opts.file])
    if (opts.json === true) {
      const keys = result.header.map((h) => fenceFileFieldIfMatched(h))
      const rowsJson = result.rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, fenceResultCell(r[i] ?? '')])))
      const headTruncated = result.rows.length < result.totalRows
      const capped = guardJsonRows(rowsJson)
      const jsonText = displaySafeJson({ items: capped.items, truncated: capped.truncated || headTruncated, totalCount: result.totalRows, ...(result.totalRows === 0 && result.preFilterRows > 0 ? { filteredFromRows: result.preFilterRows } : {}) }, 0)
      emit(jsonText)
      recordReadStat('csv_query', fullSourceBytes, jsonText, opts.file)
    } else {
      const tableText = guardAndFenceFileText(formatCsvTable(result, (opts.where ?? []).map((w) => `--where ${w}`)), 'csv-query')
      emit(tableText)
      recordReadStat('csv_query', fullSourceBytes, tableText, opts.file)
    }
    return 0
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }
}

export interface CsvProfileCliOptions {
  file: string
  delimiter?: string
  noHeader?: boolean
}

export function runCsvProfile(opts: CsvProfileCliOptions): number {
  return withSettingsRead(() => runCsvProfilePinned(opts))
}

function runCsvProfilePinned(opts: CsvProfileCliOptions): number {
  const text = readFileText(opts.file, { decode: decodeDataSource })
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }
  try {
    const profiles = profileCsv(text, {
      ...(opts.delimiter !== undefined ? { delimiter: opts.delimiter } : {}),
      ...(opts.noHeader === true ? { noHeader: true } : {}),
    })
    if (profiles.length === 0) {
      emit(`No data rows found in ${displaySafeText(opts.file)}`)
      return 0
    }
    const fullSourceBytes = sumFileSizes([opts.file])
    const profileText = guardAndFenceFileText(formatCsvProfile(profiles, redactKeyedValue), 'csv-profile')
    emit(profileText)
    recordReadStat('csv_profile', fullSourceBytes, profileText, opts.file)
    return 0
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }
}

export interface JsonOutlineCliOptions {
  file: string
  json?: boolean
  /** Keep only the top-level object keys containing this text, case-insensitively. */
  filter?: string
}

const JSON_PLACE_SEARCH_CAP = 1 << 20

function lineAndColumnAt(text: string, index: number): string {
  let line = 1
  let lineStart = 0
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) {
    line++
    lineStart = i + 1
  }
  return `line ${line}, column ${index - lineStart + 1}`
}

/** Index of the first character that makes the text invalid JSON, found by bisecting prefixes. */
function firstBadJsonIndex(text: string): number | null {
  if (text.length > JSON_PLACE_SEARCH_CAP) return null
  const isTokenError = (n: number): boolean => {
    try {
      JSON.parse(text.slice(0, n))
      return false
    } catch (e) {
      return e instanceof SyntaxError && e.message.startsWith('Unexpected token')
    }
  }
  if (!isTokenError(text.length)) return null
  let lo = 0
  let hi = text.length
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (isTokenError(mid)) hi = mid
    else lo = mid
  }
  return hi - 1
}

/** The reason and place of a parse failure, never the source lines that the parser's own message quotes. */
function parseFailureDetail(e: unknown, text: string): string {
  const yamlMark = (e as { mark?: { line?: unknown; column?: unknown }; reason?: unknown } | null)
  if (yamlMark !== null && typeof yamlMark === 'object' && typeof yamlMark.reason === 'string') {
    const m = yamlMark.mark
    const place = m !== undefined && typeof m.line === 'number' && typeof m.column === 'number' ? ` (line ${m.line + 1}, column ${m.column + 1})` : ''
    return `: ${displaySafeText(yamlMark.reason)}${place}`
  }
  if (!(e instanceof SyntaxError)) return ''
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const message = e.message
  const positioned = /^(.*?) (in|after) JSON at position (\d+)/.exec(message)
  if (positioned !== null && (positioned[1] ?? '').length <= 80) {
    const reason = `${positioned[1]}${positioned[2] === 'after' ? ' after JSON' : ''}`
    return `: ${reason} (${lineAndColumnAt(body, Number(positioned[3]))})`
  }
  if (message === 'Unexpected end of JSON input') return `: ${message} (${lineAndColumnAt(body, body.length)})`
  if (message.startsWith('Unexpected token')) {
    const at = firstBadJsonIndex(body)
    return at === null ? ': unexpected token' : `: unexpected token (${lineAndColumnAt(body, at)})`
  }
  return ': not valid JSON'
}

function runOutlineCommand(opts: JsonOutlineCliOptions, parse: (text: string) => unknown, formatLabel: string, kind: string): number {
  const text = readFileText(opts.file)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  let data: unknown
  try {
    data = parse(text)
  } catch (e) {
    emitErr(formatCommandError(`Failed to parse ${formatLabel}: ${opts.file}${parseFailureDetail(e, text)}`))
    return 1
  }

  const outline = outlineJson(data, opts.filter === undefined ? {} : { keyFilter: opts.filter })
  // Named rather than ignored: an array or scalar has no keys to narrow, and an unfiltered listing returned for a filtered request reads as though every entry matched.
  if (opts.filter !== undefined && outline.kind !== 'object') {
    emitErr(formatCommandError(`--filter narrows an object's keys, and the top level of ${opts.file} is ${outline.kind === 'array' ? 'an array' : 'a scalar'}`))
    return 1
  }
  const fullSourceBytes = sumFileSizes([opts.file])
  if (opts.json === true) {
    const jsonText = displaySafeJson(outline, 0)
    emit(jsonText)
    recordReadStat(kind, fullSourceBytes, jsonText, opts.file)
  } else {
    const text2 = formatJsonOutline(outline)
    emit(text2)
    recordReadStat(kind, fullSourceBytes, text2, opts.file)
  }
  return 0
}

export function runJsonOutline(opts: JsonOutlineCliOptions): number {
  return runOutlineCommand(opts, parseJsonOrJsonc, 'JSON', 'json_outline')
}

export interface JsonQueryCliOptions {
  file: string
  path: string
  head?: string
  json?: boolean
}

function readQueryInput(file: string, decode?: (bytes: Buffer) => string): string | null {
  if (file === '-') {
    if (process.stdin.isTTY) {
      emitErr(formatCommandError('stdin is a terminal: pipe a document in or pass a file'))
      return null
    }
    let text: string
    try {
      text = fs.readFileSync(0, 'utf8')
    } catch (e) {
      emitErr(formatCommandError(`Could not read stdin: ${e instanceof Error ? e.message : String(e)}`))
      return null
    }
    if (text.trim() === '') {
      emitErr(formatCommandError('stdin was empty: pipe a document in or pass a file'))
      return null
    }
    return text
  }
  return decode === undefined ? readFileText(file) : readFileText(file, { decode })
}

/** The property name a query ends at, which the queried value sits under in the file: `.api_key` and `servers[0].api_key` name `api_key`, and a projection or an unparseable path names nothing; a secret name earlier on the path is returned in its place, since everything below it is hidden (`users[1].password.child` names `password`). The key-anchored redaction patterns need it, since the value alone carries no name. */
export function queriedKey(spec: string): string {
  let ops: ReturnType<typeof parseJsonPath>
  try {
    ops = parseJsonPath(spec)
  } catch {
    return ''
  }
  // A secret name anywhere on the path hides what is below it, so the first one wins over the last name.
  for (const op of ops) {
    if (op.kind === 'key' || op.kind === 'recursive_key') {
      const secret = secretKeyOrEmpty(op.name)
      if (secret !== '') return secret
    }
  }
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]
    if (op?.kind === 'key' || op?.kind === 'recursive_key') return op.name
    if (op?.kind === 'project_list' || op?.kind === 'project_object') return ''
  }
  return ''
}

/** `node` with each number kept as written (1.10, 0.50, 0644) swapped for a string of its digits and a tag, or `node` itself when it holds none; `tag` is `#<nonce>:` and `kept` collects the numbers by the position the tag names. */
function tagWrittenNumbers(node: unknown, tag: string, kept: LargeInteger[]): unknown {
  if (node instanceof LargeInteger) {
    if (largeIntegerFor(node.digits) !== null) return node
    kept.push(node)
    return `${node.digits} ${tag}${kept.length - 1}`
  }
  if (Array.isArray(node)) {
    const mapped = node.map((item) => tagWrittenNumbers(item, tag, kept))
    return mapped.some((item, i) => item !== node[i]) ? mapped : node
  }
  if (node !== null && typeof node === 'object') {
    const entries = Object.entries(node)
    const mapped = entries.map(([k, v]) => [k, tagWrittenNumbers(v, tag, kept)] as const)
    return mapped.some(([, v], i) => v !== entries[i]![1]) ? Object.fromEntries(mapped) : node
  }
  return node
}

/** The tree from {@link tagWrittenNumbers} with each tagged string that redaction left as it was put back as its number; a tagged string redaction changed stays the hidden text. */
function untagWrittenNumbers(node: unknown, tag: string, kept: readonly LargeInteger[]): unknown {
  if (typeof node === 'string') {
    const at = node.lastIndexOf(` ${tag}`)
    if (at === -1) return node
    const number = kept[Number(node.slice(at + tag.length + 1))]
    return number !== undefined && node.slice(0, at) === number.digits ? number : node
  }
  if (Array.isArray(node)) return node.map((item) => untagWrittenNumbers(item, tag, kept))
  if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, untagWrittenNumbers(v, tag, kept)]))
  return node
}

/** {@link redactReadTree} for a queried value that may hold numbers kept as written: its round trip through JSON text gives such a number back as a plain one (`1.10` as `1.1`), so each is carried through the redaction as a tagged string of its digits, which hides under a secret key like any string, and is restored when nothing was hidden. */
function redactQueriedTree(value: unknown, key: string): unknown {
  const tag = `#${randomBytes(6).toString('hex')}:`
  const kept: LargeInteger[] = []
  const tagged = tagWrittenNumbers(value, tag, kept)
  if (kept.length === 0) return redactReadTree(value, key)
  return untagWrittenNumbers(redactReadTree(tagged, key), tag, kept)
}

const PRINT_LIMIT_BYTES = 16 * 1024

/** The JSON size of a value with every shared node counted once per reference, and whether any node is shared. */
function measureJsonExpansion(value: unknown): { bytes: number; shared: boolean } {
  const walk = { memo: new WeakMap<object, number>(), shared: false }
  return { bytes: sizeWithSharing(value, walk), shared: walk.shared }
}

function sizeWithSharing(node: unknown, walk: { memo: WeakMap<object, number>; shared: boolean }): number {
  if (node === null || typeof node !== 'object') return String(JSON.stringify(node) ?? 'null').length
  const known = walk.memo.get(node)
  if (known !== undefined) {
    walk.shared = true
    return known
  }
  if (typeof (node as { toJSON?: unknown }).toJSON === 'function') return String(JSON.stringify(node)).length
  let total = 2
  if (Array.isArray(node)) {
    for (const item of node) total += sizeWithSharing(item, walk) + 1
  } else {
    for (const [key, item] of Object.entries(node)) total += JSON.stringify(key).length + 2 + sizeWithSharing(item, walk) + 1
  }
  walk.memo.set(node, total)
  return total
}

/** The first `head` items, or the last `tail` items, of one array a query returned, with the notice that says how many were left out; undefined when no limit applies or the array already fits. Shared by `json-query` and `mcp-output --json-query`, so the two cut and say it alike. */
export function limitQueriedArray(node: unknown, head: number | undefined, tail: number | undefined): { total: number; items: unknown[]; notice: string } | undefined {
  if (!Array.isArray(node)) return undefined
  const total = node.length
  if (head !== undefined && tail !== undefined) {
    if (total <= head + tail) return undefined
    return { total, items: [...node.slice(0, head), ...node.slice(total - tail)], notice: headElidedNotice(total - head - tail, 'item') }
  }
  if (head !== undefined) return total > head ? { total, items: node.slice(0, head), notice: headElidedNotice(total - head, 'item') } : undefined
  if (tail !== undefined) return total > tail ? { total, items: node.slice(total - tail), notice: headElidedNotice(total - tail, 'item').replace('--head', '--tail') } : undefined
  return undefined
}

function runQueryCommand(opts: JsonQueryCliOptions, parse: (text: string) => unknown, formatLabel: string, guardTag: string, kind: string): number {
  return withSettingsRead(() => runQueryCommandPinned(opts, parse, formatLabel, guardTag, kind))
}

function runQueryCommandPinned(
  opts: JsonQueryCliOptions,
  parse: (text: string) => unknown,
  formatLabel: string,
  guardTag: string,
  kind: string,
): number {
  const text = readQueryInput(opts.file)
  if (text === null) {
    if (opts.file !== '-') {
      emitErr(formatCommandError(couldNotReadError(opts.file)))
    }
    return 1
  }

  let data: unknown
  try {
    data = parse(text)
  } catch (e) {
    emitErr(formatCommandError(`Failed to parse ${formatLabel}: ${opts.file === '-' ? '<stdin>' : opts.file}${parseFailureDetail(e, text)}`))
    return 1
  }

  let head: number | undefined
  try {
    head = opts.head !== undefined ? requireNonNegativeStrictInt('--head', opts.head) : undefined
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }

  try {
    const result = queryJson(data, opts.path)
    const key = queriedKey(opts.path)
    const fullSourceBytes = opts.file === '-' ? Math.min(Buffer.byteLength(text), PER_FILE_COUNTERFACTUAL_CEILING) : sumFileSizes([opts.file])
    const detail = opts.file === '-' ? '<stdin>' : opts.file

    if (!result.fanned) {
      // Cut to --head on the parsed node before anything is measured or redacted: the caller asked for those items, so only they are measured and redacted. Shared anchors expand when measured, and redaction copies each reference away, so a bounded document is outlined from the parsed node and never redacted.
      const node = result.items[0]
      const headCut = limitQueriedArray(node, head, undefined)
      const expansion = measureJsonExpansion(headCut?.items ?? node)
      const isRoot = opts.path === '$' || opts.path === '.'
      const bounded = expansion.bytes > PRINT_LIMIT_BYTES && (isRoot || expansion.shared)
      if (!bounded && headCut !== undefined) {
        const limited = headCut.items.map((item) => redactQueriedTree(item, key))
        if (opts.json === true) {
          const capped = guardJsonRows(limited)
          const jsonText = displaySafeJson(
            { items: capped.items, truncated: capped.truncated || limited.length < headCut.total, totalCount: headCut.total },
            0,
          )
          emit(jsonText)
          recordReadStat(kind, fullSourceBytes, jsonText, detail)
        } else {
          const lines = limited.map((item) => displaySafeJson(item, 0))
          lines.push(headCut.notice)
          const plainText = lines.join('\n')
          emitGuarded(plainText, guardTag)
          recordReadStat(kind, fullSourceBytes, plainText, detail)
        }
        return 0
      }
      // A lone number prints as the file wrote it (0644, 1e3, 1.10); under --json it is the nearest JSON value, a string where JSON has no literal for it.
      const writtenText = !bounded && opts.json !== true && node instanceof LargeInteger ? redactKeyedValue(key, node.digits) : undefined
      const value = bounded ? node : redactReadTree(node, key)
      let valueText = bounded ? '' : writtenText ?? (opts.json === true ? displaySafeJson(value, 0) : displaySafeJson(value))
      let cut = bounded
      // Text under a key is capped by emitGuarded below; JSON cannot be cut mid-value, so it gets the outline the root gets.
      if (!bounded && (isRoot || opts.json === true) && Buffer.byteLength(valueText, 'utf8') > PRINT_LIMIT_BYTES) cut = true
      if (cut) {
        let outline = outlineJson(value)
        const render = (o: typeof outline): string => (opts.json === true ? displaySafeJson(o, 0) : formatJsonOutline(o))
        valueText = render(outline)
        // An object with thousands of keys has an outline as large as the value, so keep the first keys that fit the print limit.
        if (outline.kind === 'object' && Buffer.byteLength(valueText, 'utf8') > PRINT_LIMIT_BYTES) {
          const all = outline.fields
          let n = all.length
          while (n > 1 && Buffer.byteLength(valueText, 'utf8') > PRINT_LIMIT_BYTES) {
            n = Math.floor(n / 2)
            outline = { ...outline, fields: all.slice(0, n) }
            valueText = render(outline)
          }
          if (opts.json !== true) valueText = `${valueText}\n(first ${n} of ${all.length} keys)`
        }
        const shown = displaySafeText(opts.path)
        // `..<key>` would search every level, so the root asks for one level and a nested value extends its own path.
        const base = isRoot ? '' : shown
        const keyPath = Array.isArray(node) ? `${base}[<index>]` : `${base}.<key>`
        const target = opts.file === '-' ? '-' : quotedArg(detail)
        const notice = `token-goat: ${shown} is over the ${PRINT_LIMIT_BYTES}-byte print limit, so it prints as an outline; query one key with token-goat ${guardTag} ${target} ${quotedArg(keyPath)}`
        if (opts.json === true) emitErr(notice)
        else valueText = `${valueText}\n${notice}`
      }
      if (opts.json !== true && !cut) emitGuarded(valueText, guardTag)
      else emit(valueText)
      recordReadStat(kind, fullSourceBytes, valueText, detail)
      return 0
    }

    const totalCount = result.items.length
    // Zero matches is a miss, exit 1 like a missing key, and xml-query's empty envelope under --json; a search the traversal limit cut short is not conclusive, so it keeps its notice below.
    if (totalCount === 0 && !result.truncated) {
      if (opts.json === true) {
        const jsonText = displaySafeJson({ items: [], truncated: false, totalCount: 0 }, 0)
        emit(jsonText)
        recordReadStat(kind, fullSourceBytes, jsonText, detail)
      }
      emitErr(formatCommandError(noMatchMessage(opts.path, result)))
      return 1
    }
    const limited = (head !== undefined ? result.items.slice(0, head) : result.items).map((item) => redactQueriedTree(item, key))
    const headTruncated = limited.length < totalCount

    if (opts.json === true) {
      const capped = guardJsonRows(limited)
      const jsonText = displaySafeJson({ items: capped.items, truncated: capped.truncated || headTruncated || result.truncated, totalCount }, 0)
      emit(jsonText)
      recordReadStat(kind, fullSourceBytes, jsonText, detail)
    } else {
      const lines = limited.map((item) => displaySafeJson(item, 0))
      if (headTruncated) {
        lines.push(headElidedNotice(totalCount - limited.length, 'item'))
      }
      if (result.truncated) {
        lines.push(traversalLimitNotice(totalCount))
      }
      const plainText = lines.join('\n')
      emitGuarded(plainText, guardTag)
      recordReadStat(kind, fullSourceBytes, plainText, detail)
    }
    return 0
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }
}

export function runJsonQuery(opts: JsonQueryCliOptions): number {
  const parse = (text: string): unknown => parseJsonOrJsonc(text, { keepLargeIntegers: true })
  return runQueryCommand(opts, parse, 'JSON', 'json-query', 'json_query')
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
}

// Resolve each aliased node once: js-yaml shares one object per anchor, and re-expanding it grows 2^depth.
function resolveYamlMergeKeys(node: unknown, resolved = new WeakMap<object, unknown>()): unknown {
  if (node === null || typeof node !== 'object') return node
  const done = resolved.get(node)
  if (done !== undefined) return done
  if (Array.isArray(node)) {
    const items = node.map((item) => resolveYamlMergeKeys(item, resolved))
    resolved.set(node, items)
    return items
  }
  if (!isPlainObject(node)) return node
  const merged: Record<string, unknown> = {}
  const mergeVal = node['<<']
  if (mergeVal !== undefined) {
    const sources = Array.isArray(mergeVal) ? mergeVal : [mergeVal]
    for (const src of [...sources].reverse()) {
      const expanded = resolveYamlMergeKeys(src, resolved)
      if (isPlainObject(expanded)) Object.assign(merged, expanded)
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === '<<') continue
    merged[key] = resolveYamlMergeKeys(value, resolved)
  }
  resolved.set(node, merged)
  return merged
}

export function parseYamlDocument(text: string): unknown {
  return loadYamlDocument(text)
}

/** The same document with every scalar kept as the text it was written as (`2.0` stays `2.0`, `~` stays `~`), for printing one value back the way the file spells it. */
export function parseYamlDocumentAsWritten(text: string): unknown {
  try {
    return loadYamlDocument(text, { schema: FAILSAFE_SCHEMA })
  } catch {
    // The as-written load rejects a type tag (`!!int "8080"`); the typed load keeps the values, and a file that is not YAML still throws from it.
    return loadYamlDocument(text)
  }
}

// A local tag (`!Ref`, `!Sub`, `!reference`, `!secret`) names a type this reader does not know: the tag is dropped and the value under it kept, for a scalar, a sequence and a mapping. A `!!` tag is another prefix and keeps its meaning.
const LOCAL_TAGS = [
  defineScalarTag('!', { matchByTagPrefix: true, resolve: (source) => source, identify: () => false }),
  { ...seqTag, tagName: '!', matchByTagPrefix: true, identify: () => false },
  { ...mapTag, tagName: '!', matchByTagPrefix: true, identify: () => false },
]
const CORE_LOCAL_SCHEMA = new Schema([...CORE_SCHEMA.tags, ...LOCAL_TAGS])
const FAILSAFE_LOCAL_SCHEMA = new Schema([...FAILSAFE_SCHEMA.tags, ...LOCAL_TAGS])

function withLocalTags(options?: LoadOptions): LoadOptions {
  return { ...options, schema: options?.schema === FAILSAFE_SCHEMA ? FAILSAFE_LOCAL_SCHEMA : CORE_LOCAL_SCHEMA }
}

function loadYamlDocument(text: string, options?: LoadOptions): unknown {
  return selectYamlDocuments(loadAllYaml(text, withLocalTags(options)).map((doc) => resolveYamlMergeKeys(doc)))
}

function selectYamlDocuments(docs: unknown[]): unknown {
  // A trailing/leading `---` or a comment-only document parses to an empty (null) document; it must not turn a single real document into a stream.
  const real = docs.filter((d) => d !== null && d !== undefined)
  if (real.length === 0) return docs.length === 1 ? docs[0] : null
  return real.length === 1 ? real[0] : docs
}

/** Like `parseYamlDocument`, but an integer too large for a JS number keeps the digits the file wrote. */
export function parseYamlDocumentKeepingIntegers(text: string): unknown {
  const plain = loadAllYaml(text, withLocalTags()).map((doc) => resolveYamlMergeKeys(doc))
  let written: unknown[] = []
  try {
    written = loadAllYaml(text, withLocalTags({ schema: FAILSAFE_SCHEMA })).map((doc) => resolveYamlMergeKeys(doc))
  } catch {
    // The as-written load rejects a type tag, so the first load's values stand and no large integer keeps its digits.
  }
  return selectYamlDocuments(plain.map((doc, i) => keepYamlLargeIntegers(doc, written[i], new WeakSet<object>())))
}

// Walks the parsed document and its as-written twin in step: the twin carries each number's source text as a string.
function keepYamlLargeIntegers(plain: unknown, written: unknown, seen: WeakSet<object>): unknown {
  if (typeof plain === 'number') {
    const big = typeof written === 'string' ? (largeIntegerFor(written) ?? writtenNumberFor(written)) : null
    return big !== null && big.numeric === plain ? big : plain
  }
  if (plain === null || typeof plain !== 'object' || seen.has(plain)) return plain
  seen.add(plain)
  if (Array.isArray(plain)) {
    const twin = Array.isArray(written) ? written : []
    plain.forEach((item, i) => {
      plain[i] = keepYamlLargeIntegers(item, twin[i], seen)
    })
  } else if (isPlainObject(plain)) {
    const twin = typeof written === 'object' && written !== null ? (written as Record<string, unknown>) : {}
    for (const key of Object.keys(plain)) {
      plain[key] = keepYamlLargeIntegers(plain[key], twin[key], seen)
    }
  }
  return plain
}

export function runYamlOutline(opts: JsonOutlineCliOptions): number {
  return runOutlineCommand(opts, parseYamlDocument, 'YAML', 'yaml_outline')
}

export function runYamlQuery(opts: JsonQueryCliOptions): number {
  return runQueryCommand(opts, parseYamlDocumentKeepingIntegers, 'YAML', 'yaml-query', 'yaml_query')
}

export interface XmlOutlineCliOptions {
  file: string
  json?: boolean
  maxDepth?: number
}

export function runXmlOutline(opts: XmlOutlineCliOptions): number {
  const text = readFileText(opts.file)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  let summary: XmlOutlineSummary
  try {
    summary = outlineXml(text, { ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}) })
  } catch (e) {
    emitErr(formatCommandError(new CliError([`Failed to parse XML: ${opts.file}`, extractErrorMessage(e)])))
    return 1
  }

  const fullSourceBytes = sumFileSizes([opts.file])
  if (opts.json === true) {
    const jsonText = redactReadJson(summary)
    emit(jsonText)
    recordReadStat('xml_outline', fullSourceBytes, jsonText, opts.file)
  } else {
    const outlineText = formatXmlOutline(summary)
    emitGuarded(outlineText, 'xml-outline')
    recordReadStat('xml_outline', fullSourceBytes, outlineText, opts.file)
  }
  return 0
}

export interface XmlQueryCliOptions {
  file: string
  path?: string
  xpath?: string
  head?: string
  json?: boolean
  withLines?: boolean
  decodeEmbeddedXml?: boolean
}

export function runXmlQuery(opts: XmlQueryCliOptions): number {
  const text = readQueryInput(opts.file, decodeDataSource)
  if (text === null) {
    if (opts.file !== '-') {
      emitErr(formatCommandError(couldNotReadError(opts.file)))
    }
    return 1
  }

  const queryPath = (opts.xpath ?? opts.path ?? '').trim()
  if (!queryPath) {
    emitErr(formatCommandError('Must provide a path or --xpath <expression>'))
    return 1
  }

  // Git Bash rewrites an argument that starts with a slash into the Git install folder plus the rest, so the selector arrives as `C:/Program Files/Git/feed/entry`.
  const mangled = /^[A-Za-z]:[\\/](?:[^\\/]+[\\/])*?Git[\\/](.+)$/.exec(queryPath)?.[1]
  if (mangled !== undefined && /Program Files/i.test(queryPath)) {
    const command = ['token-goat', 'xml-query', opts.file === '-' ? '-' : quotedArg(opts.file), ...(opts.xpath !== undefined ? ['--xpath'] : []), quotedArg(mangled)].join(' ')
    emitErr(formatCommandError(`${echoedValue(queryPath)} is a Windows path: Git Bash turned the slash that starts the selector into one. Leave the first slash off: ${command}`))
    return 1
  }

  let head: number | undefined
  try {
    head = opts.head !== undefined ? requireNonNegativeStrictInt('--head', opts.head) : undefined
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }

  try {
    const result = queryXml(text, queryPath, { ...(opts.xpath !== undefined ? { xpath: opts.xpath } : {}) })
    const pathSecret = xmlPathSecretName(queryPath)
    const fullSourceBytes = opts.file === '-' ? Math.min(Buffer.byteLength(text), PER_FILE_COUNTERFACTUAL_CEILING) : sumFileSizes([opts.file])
    const detail = opts.file === '-' ? '<stdin>' : opts.file

    if (result.attributeValues !== undefined) {
      if (result.attributeValues.length === 0) {
        if (opts.json === true) {
          const jsonText = displaySafeJson({ items: [], truncated: false, totalCount: 0 }, 0)
          emit(jsonText)
          recordReadStat('xml_query', fullSourceBytes, jsonText, detail)
        } else {
          emitErr(formatCommandError(`No attributes matched path: ${echoedValue(queryPath)}`))
        }
        return 1
      }

      const totalCount = result.attributeValues.length
      const limitedNodes =
        result.attributeNodes !== undefined
          ? head !== undefined
            ? result.attributeNodes.slice(0, head)
            : result.attributeNodes
          : undefined
      const limited = head !== undefined ? result.attributeValues.slice(0, head) : result.attributeValues
      const headTruncated = limited.length < totalCount

      if (!result.fanned && totalCount === 1) {
        let val = limited[0] ?? ''
        if (opts.decodeEmbeddedXml) {
          const decoded = tryDecodeEmbeddedXml(val)
          if (decoded.decoded) val = decoded.text
        }
        val = redactKeyedValueUnder(limitedNodes?.[0]?.attrName ?? '', pathSecret, val)
        let outText = ''
        if (opts.json === true) {
          if (opts.withLines && limitedNodes && limitedNodes[0]) {
            outText = redactReadJson(
              { value: val, lineStart: limitedNodes[0].node.line, lineEnd: limitedNodes[0].node.lineEnd },
              0,
            )
          } else {
            outText = redactReadJson(val, 0)
          }
        } else {
          if (opts.withLines && limitedNodes && limitedNodes[0]) {
            outText = `# Line: L${limitedNodes[0].node.line}\n${val}`
          } else {
            outText = val
          }
        }
        emitGuarded(outText, 'xml-query')
        recordReadStat('xml_query', fullSourceBytes, outText, detail)
        return 0
      }

      if (opts.json === true) {
        let itemsToSerialize: unknown[] = limited.map((val, i) => redactKeyedValueUnder(limitedNodes?.[i]?.attrName ?? '', pathSecret, val))
        if (opts.withLines && limitedNodes) {
          itemsToSerialize = limitedNodes.map((an) => {
            let val = an.value
            if (opts.decodeEmbeddedXml) {
              const decoded = tryDecodeEmbeddedXml(val)
              if (decoded.decoded) val = decoded.text
            }
            val = redactKeyedValueUnder(an.attrName, pathSecret, val)
            return {
              value: val,
              lineStart: an.node.line,
              lineEnd: an.node.lineEnd,
            }
          })
        } else if (opts.decodeEmbeddedXml) {
          itemsToSerialize = limited.map((val, i) => {
            const decoded = tryDecodeEmbeddedXml(val)
            return redactKeyedValueUnder(limitedNodes?.[i]?.attrName ?? '', pathSecret, decoded.decoded ? decoded.text : val)
          })
        }
        const capped = guardJsonRows(itemsToSerialize)
        const jsonText = redactReadJson(
          { items: capped.items, truncated: capped.truncated || headTruncated, totalCount },
          0,
        )
        emit(jsonText)
        recordReadStat('xml_query', fullSourceBytes, jsonText, detail)
      } else {
        const lines: string[] = []
        for (let i = 0; i < limited.length; i++) {
          let val = limited[i] ?? ''
          if (opts.decodeEmbeddedXml) {
            const decoded = tryDecodeEmbeddedXml(val)
            if (decoded.decoded) val = decoded.text
          }
          const nodeInfo = limitedNodes ? limitedNodes[i] : undefined
          val = redactKeyedValueUnder(nodeInfo?.attrName ?? '', pathSecret, val)
          if (opts.withLines && nodeInfo) {
            lines.push(`# Line: L${nodeInfo.node.line}\n${val}`)
          } else {
            lines.push(val)
          }
        }
        if (headTruncated) {
          lines.push(headElidedNotice(totalCount - limited.length, 'item'))
        }
        const plainText = lines.join('\n')
        emitGuarded(plainText, 'xml-query')
        recordReadStat('xml_query', fullSourceBytes, plainText, detail)
      }
      return 0
    }

    if (result.items.length === 0) {
      if (opts.json === true) {
        const jsonText = displaySafeJson({ items: [], truncated: false, totalCount: 0 }, 0)
        emit(jsonText)
        recordReadStat('xml_query', fullSourceBytes, jsonText, detail)
      } else {
        // A dot-path splits at each dot, so a tag name with a dot can only be matched through --xpath.
        const dotHint = opts.xpath === undefined && queryPath.includes('.') ? `. For a tag name with a dot, use --xpath, e.g. --xpath ${echoedValue('/parent/name.with.dot')}` : ''
        emitErr(formatCommandError(`No elements matched path: ${echoedValue(queryPath)}${dotHint}`))
      }
      return 1
    }

    if (!result.fanned && result.items.length === 1) {
      const node = redactXmlNodeSecrets(result.items[0]!, pathSecret)
      if (opts.json === true) {
        const jsonVal = xmlNodeToJson(node, {
          ...(opts.withLines ? { withLines: true } : {}),
          ...(opts.decodeEmbeddedXml ? { decodeEmbedded: true } : {}),
        })
        const jsonText = displaySafeJson(jsonVal)
        emit(jsonText)
        recordReadStat('xml_query', fullSourceBytes, jsonText, detail)
      } else {
        let xmlText = serializeXmlNode(
          node,
          0,
          opts.decodeEmbeddedXml ? { decodeEmbedded: true } : {},
        )
        if (opts.withLines) {
          xmlText = `# Lines: L${node.line}-L${node.lineEnd}\n${xmlText}`
        }
        emitGuarded(xmlText, 'xml-query')
        recordReadStat('xml_query', fullSourceBytes, xmlText, detail)
      }
      return 0
    }

    const totalCount = result.items.length
    const limited = (head !== undefined ? result.items.slice(0, head) : result.items).map((n) => redactXmlNodeSecrets(n, pathSecret))
    const headTruncated = limited.length < totalCount

    if (opts.json === true) {
      const jsonItems = limited.map((n) =>
        xmlNodeToJson(n, {
          ...(opts.withLines ? { withLines: true } : {}),
          ...(opts.decodeEmbeddedXml ? { decodeEmbedded: true } : {}),
        }),
      )
      const capped = guardJsonRows(jsonItems)
      const jsonText = redactReadJson(
        { items: capped.items, truncated: capped.truncated || headTruncated, totalCount },
        0,
      )
      emit(jsonText)
      recordReadStat('xml_query', fullSourceBytes, jsonText, detail)
    } else {
      const blocks = limited.map((node) => {
        let block = serializeXmlNode(
          node,
          0,
          opts.decodeEmbeddedXml ? { decodeEmbedded: true } : {},
        )
        if (opts.withLines) {
          block = `# Lines: L${node.line}-L${node.lineEnd}\n${block}`
        }
        return block
      })
      if (headTruncated) {
        blocks.push(headElidedNotice(totalCount - limited.length, 'element'))
      }
      const plainText = blocks.join('\n')
      emitGuarded(plainText, 'xml-query')
      recordReadStat('xml_query', fullSourceBytes, plainText, detail)
    }
    return 0
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }
}

/** The first secret element name a query path goes through, or empty: the elements it returns sit below it in the file, and the nodes carry no parent to say so. Bracketed predicates are dropped first, so a value in a filter names nothing; a path with a dotted tag may split it, which only hides more. */
function xmlPathSecretName(queryPath: string): string {
  for (const name of queryPath.replace(/\[[^\]]*\]/g, '').split(/[./@\s()|*=,'"]+/)) {
    const secret = secretKeyOrEmpty(name)
    if (secret !== '') return secret
  }
  return ''
}

/** An XML node with every value redacted under the name it sits at: its text under its tag, each attribute under its own name, so a `<password>` element or a `password` attribute prints as the shared key-anchored rule redacts that key. Plain and `--json` output both print from this copy. */
function redactXmlNodeSecrets(node: XmlNode, outer = ''): XmlNode {
  const below = outer || secretKeyOrEmpty(node.tag)
  const attributes = Object.fromEntries(Object.entries(node.attributes).map(([k, v]) => [k, redactKeyedValueUnder(k, below, v)]))
  return {
    ...node,
    attributes,
    text: redactKeyedValueUnder(node.tag, outer, node.text),
    children: node.children.map((c) => redactXmlNodeSecrets(c, below)),
    ...(node.mixed
      ? { mixed: node.mixed.map((part) => (typeof part === 'string' ? redactKeyedValueUnder(node.tag, outer, part) : redactXmlNodeSecrets(part, below))) }
      : {}),
  }
}

export interface HtmlOutlineCliOptions {
  file: string
  json?: boolean
}

export function runHtmlOutline(opts: HtmlOutlineCliOptions): number {
  const text = readFileText(opts.file)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  const summary = outlineHtml(text, htmlParseOptionsFor(opts.file))
  const fullSourceBytes = sumFileSizes([opts.file])
  if (opts.json === true) {
    const jsonText = displaySafeJson(fenceJsonStrings(summary, fenceHtmlFieldIfMatched))
    emit(jsonText)
    recordReadStat('html_outline', fullSourceBytes, jsonText, opts.file)
  } else {
    const outlineText = formatHtmlOutline(summary)
    emit(guardRedactAndFence(outlineText, 'html-outline', UNTRUSTED_HTML_TAG))
    recordReadStat('html_outline', fullSourceBytes, outlineText, opts.file)
  }
  return 0
}

export interface HtmlQueryCliOptions {
  file: string
  selector: string
  head?: string
  json?: boolean
  text?: boolean
  attr?: string
  content?: boolean
}

/** The attribute an html-query asks for: `--attr`, or the `@name` that ends the selector, lower-cased as the parser keys it. */
function htmlQueriedAttribute(opts: HtmlQueryCliOptions): string {
  return (opts.attr ?? /@([a-zA-Z0-9_:-]+)$/.exec(opts.selector.trim())?.[1] ?? '').toLowerCase()
}

/** Each attribute value redacted under its own name, as xml-query does, so a credential held in an attribute never prints. */
function redactHtmlAttributes(attributes: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, redactKeyedValue(k, v)]))
}

export function runHtmlQuery(opts: HtmlQueryCliOptions): number {
  const text = readFileText(opts.file)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  let head: number | undefined
  try {
    head = opts.head !== undefined ? requireNonNegativeStrictInt('--head', opts.head) : undefined
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }

  try {
    if (opts.content === true && (opts.text === true || opts.attr !== undefined)) {
      throw new Error('--content cannot be combined with --text or --attr')
    }

    const querySelector = opts.attr ? `${opts.selector}@${opts.attr}` : opts.selector
    const result = queryHtml(text, querySelector, htmlParseOptionsFor(opts.file))
    if (opts.content === true && result.attributeValues !== undefined) {
      throw new Error('--content cannot be combined with attribute selectors')
    }
    if (
      opts.content === true
      && result.elements.some((node) => node.tag !== 'script' && node.tag !== 'style')
    ) {
      throw new Error('--content only supports script or style elements')
    }
    const fullSourceBytes = sumFileSizes([opts.file])

    if (result.attributeValues !== undefined) {
      if (result.attributeValues.length === 0) {
        if (opts.json === true) {
          const jsonText = displaySafeJson({ items: [], truncated: false, totalCount: 0 }, 0)
          emit(jsonText)
          recordReadStat('html_query', fullSourceBytes, jsonText, opts.file)
        } else {
          emitErr(formatCommandError(`No attributes matched selector: ${echoedValue(opts.selector)}`))
        }
        return 1
      }

      const totalCount = result.attributeValues.length
      const attrName = htmlQueriedAttribute(opts)
      const limited = (head !== undefined ? result.attributeValues.slice(0, head) : result.attributeValues).map((v) => redactKeyedValue(attrName, v))
      const headTruncated = limited.length < totalCount

      if (opts.json === true) {
        const capped = guardJsonRows(limited.map(fenceHtmlFieldIfMatched))
        const jsonText = displaySafeJson({ items: capped.items, truncated: capped.truncated || headTruncated, totalCount }, 0)
        emit(jsonText)
        recordReadStat('html_query', fullSourceBytes, jsonText, opts.file)
      } else {
        const lines = limited.map((item) => item)
        if (headTruncated) {
          lines.push(headElidedNotice(totalCount - limited.length, 'item'))
        }
        const plainText = lines.join('\n')
        emit(guardRedactAndFence(plainText, 'html-query', UNTRUSTED_HTML_TAG))
        recordReadStat('html_query', fullSourceBytes, plainText, opts.file)
      }
      return 0
    }

    if (result.elements.length === 0) {
      if (opts.json === true) {
        const jsonText = displaySafeJson({ items: [], truncated: false, totalCount: 0 }, 0)
        emit(jsonText)
        recordReadStat('html_query', fullSourceBytes, jsonText, opts.file)
      } else {
        emitErr(formatCommandError(`No elements matched selector: ${echoedValue(opts.selector)}`))
      }
      return 1
    }

    const totalCount = result.elements.length
    const limited = head !== undefined ? result.elements.slice(0, head) : result.elements
    const headTruncated = limited.length < totalCount

    if (opts.json === true) {
      const jsonItems = limited.map((n) =>
        fenceJsonStrings(
          opts.content === true
            ? {
                tag: n.tag,
                attributes: redactHtmlAttributes(n.attributes),
                content: redactKeyedValue(n.tag, n.text),
                line: n.line,
                endLine: n.endLine,
              }
            : {
                tag: n.tag,
                attributes: redactHtmlAttributes(n.attributes),
                text: redactKeyedValue(n.tag, extractNodeText(n, text)),
                line: n.line,
                endLine: n.endLine,
              },
          fenceHtmlFieldIfMatched,
        ),
      )
      const capped = guardJsonRows(jsonItems)
      const jsonText = displaySafeJson({ items: capped.items, truncated: capped.truncated || headTruncated, totalCount })
      emit(jsonText)
      recordReadStat('html_query', fullSourceBytes, jsonText, opts.file)
    } else if (opts.content === true || opts.text === true) {
      const textLines = limited
        .map((n) => redactKeyedValue(n.tag, opts.content === true ? n.text : extractNodeText(n, text)))
        .filter(Boolean)
      if (headTruncated) {
        textLines.push(headElidedNotice(totalCount - limited.length, 'element'))
      }
      const plainText = textLines.join('\n\n')
      emit(guardRedactAndFence(plainText, 'html-query', UNTRUSTED_HTML_TAG))
      recordReadStat('html_query', fullSourceBytes, plainText, opts.file)
    } else {
      const blocks = limited.map((node) => serializeHtmlNode(node, 0, text))
      if (headTruncated) {
        blocks.push(headElidedNotice(totalCount - limited.length, 'element'))
      }
      const plainText = blocks.join('\n\n')
      emit(guardRedactAndFence(plainText, 'html-query', UNTRUSTED_HTML_TAG))
      recordReadStat('html_query', fullSourceBytes, plainText, opts.file)
    }
    return 0
  } catch (e) {
    emitErr(formatCommandError(e))
    return 1
  }
}

export interface HtmlLintCliOptions {
  file: string
  json?: boolean
  strict?: boolean
}

export function runHtmlLint(opts: HtmlLintCliOptions): number {
  const text = readFileText(opts.file)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  const parseOptions = htmlParseOptionsFor(opts.file)
  const report = lintHtml(text, parseOptions)
  const isClean = opts.strict ? (report.errors.length === 0 && report.warnings.length === 0) : report.errors.length === 0

  if (opts.json === true) {
    emit(displaySafeJson(report))
    return isClean ? 0 : 1
  }

  if (report.errors.length === 0 && report.warnings.length === 0) {
    emit(`✓ ${displaySafeText(opts.file)}: HTML structure is valid (all tags balanced, no duplicate IDs, void elements respected).`)
    return 0
  }

  const lines: string[] = []
  if (report.errors.length > 0) {
    lines.push(`Errors found in ${displaySafeText(opts.file)} (${report.errors.length}):`)
    for (const err of report.errors) {
      lines.push(`  line ${err.line}: [${err.rule}] ${displaySafeText(err.message)}`)
    }
  }

  if (report.warnings.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push(`Warnings in ${displaySafeText(opts.file)} (${report.warnings.length}):`)
    for (const warn of report.warnings) {
      lines.push(`  line ${warn.line}: [${warn.rule}] ${displaySafeText(warn.message)}`)
    }
  }

  const unbalanced = Object.entries(report.tagCounts).filter(([, c]) => c.diff !== 0)
  if (unbalanced.length > 0) {
    lines.push('', 'Unbalanced tags:')
    for (const [tag, counts] of unbalanced) {
      lines.push(`  <${tag}>: open=${counts.open}, close=${counts.close}, diff=${counts.diff}`)
    }
  }

  emit(lines.join('\n'))
  return isClean ? 0 : 1
}

export interface OpenApiOutlineCliOptions {
  file: string
  json?: boolean
}

interface LoadedOpenApi {
  spec: unknown
  rows: OpenApiOperationRow[]
}

function loadOpenApiOperations(file: string): LoadedOpenApi | null {
  const text = readFileText(file)
  if (text === null) {
    emitErr(formatCommandError(couldNotReadError(file)))
    return null
  }

  let spec: unknown
  try {
    spec = parseOpenApiSpec(text, file)
  } catch (e) {
    emitErr(formatCommandError(`Failed to parse OpenAPI spec (not valid JSON or YAML): ${file}${parseFailureDetail(e, text)}`))
    return null
  }

  return { spec, rows: listOperations(spec) }
}

export function runOpenApiOutline(opts: OpenApiOutlineCliOptions): number {
  const loaded = loadOpenApiOperations(opts.file)
  if (loaded === null) return 1
  const operations = loaded.rows
  const external = externalPathItemRefs(loaded.spec)
  if (external.count > 0 && external.first !== undefined) {
    const many = external.count !== 1
    emitErr(displaySafeText(`token-goat: ${external.count} path item${many ? 's point' : ' points'} to another file and ${many ? 'were' : 'was'} not opened; first: ${external.first}`))
  }
  const fullSourceBytes = sumFileSizes([opts.file])
  if (opts.json === true) {
    // A bare array has no room to say it was cut, so a cut listing becomes the {items, truncated, totalCount} envelope every other capped --json listing uses; an uncut one stays the array it always was. The cap is measured on the text as printed, envelope included.
    const jsonText = capListField({ items: operations }, 'items', (o) => redactReadJson(o.truncated === true ? o : o.items, 0))
    if (jsonText.startsWith('{')) {
      const cut = JSON.parse(jsonText) as { items: unknown[]; totalCount: number }
      emitErr(`token-goat: openapi-outline --json shows ${cut.items.length} of ${cut.totalCount} operations, the most that fit overflow_guard.max_tokens; open one with openapi-op ${displaySafeText(quotedArg(opts.file))} "METHOD /path".`)
    }
    emit(jsonText)
    recordReadStat('openapi_outline', fullSourceBytes, jsonText, opts.file)
  } else {
    const text = formatOpenApiOutline(operations)
    emitGuarded(text, 'openapi-outline')
    recordReadStat('openapi_outline', fullSourceBytes, text, opts.file)
  }
  return 0
}

export interface OpenApiOpCliOptions {
  file: string
  operation: string
  json?: boolean
}

/** The dot path a local reference `#/a/b` has in the document, or the deepest prefix of it whose keys the dot grammar can spell (no dot, bracket or leading digit in a key) and whether that prefix is the whole of it. */
function refDotPath(ref: string): { path: string; whole: boolean } {
  const keys = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
  const safe: string[] = []
  for (const key of keys) {
    if (!isDotPathSafeKey(key) || /^\d/.test(key)) break
    safe.push(key)
  }
  return { path: safe.join('.'), whole: safe.length === keys.length }
}

/** The note an `openapi-op` answer carries when some references stayed as names: how many, and the command that opens the first one. The file and the path are fenced as printed text and quoted as command arguments. */
function unexpandedNote(unexpanded: readonly string[], file: string): string | undefined {
  const first = unexpanded[0]
  if (first === undefined) return undefined
  const { path: dotPath, whole } = refDotPath(first)
  const tool = /\.json$/i.test(file) ? 'json-query' : 'yaml-query'
  const count = `${unexpanded.length} reference${unexpanded.length === 1 ? ' is' : 's are'} shown by name and not expanded, to fit the output cap`
  const where = whole ? '' : ' (the deepest part of it the path grammar can spell)'
  return displaySafeText(`note: ${count}; first: ${first}. Open it${where} with: token-goat ${tool} ${quotedArg(file)} ${quotedArg(dotPath)}`)
}

/** The `--json` form of an operation, with the references left unexpanded and a note naming the command that opens the first, when there are any. */
function withUnexpanded(op: OpenApiOperation, unexpanded: readonly string[], file: string): OpenApiOperation & { unexpanded?: string[]; note?: string } {
  if (unexpanded.length === 0) return op
  return { ...op, unexpanded: [...unexpanded], note: unexpandedNote(unexpanded, file) as string }
}

export function runOpenApiOp(opts: OpenApiOpCliOptions): number {
  const loaded = loadOpenApiOperations(opts.file)
  if (loaded === null) return 1
  const operations = loaded.rows
  const row = findOperation(operations, opts.operation)
  const cfg = loadConfig()
  const capTokens = cfg.overflow_guard.enabled ? cfg.overflow_guard.max_tokens : Number.POSITIVE_INFINITY
  const renderFor = (op: OpenApiOperation, unexpanded: string[]): string =>
    opts.json === true ? redactReadJson(withUnexpanded(op, unexpanded, opts.file), 0) : formatOperationDetail(op, unexpandedNote(unexpanded, opts.file))
  const opened = row === undefined ? undefined : openOperationToFit(loaded.spec, row, (op, unexpanded) => estimateTokens(renderFor(op, unexpanded)) <= capTokens)
  const match = opened?.op

  if (match === undefined) {
    const messages = [`Operation ${echoedValue(opts.operation)} not found in ${echoedValue(opts.file)}`]
    const closes = rankSimilarNames(operations.map(operationLabel), opts.operation)
    if (closes.length > 0) messages.push(...didYouMeanLines(closes))
    else if (operations.length > 0) messages.push(`Try: token-goat openapi-outline ${quotedArg(opts.file)}`)
    emitErr(formatCommandError(new CliError(messages)))
    return 1
  }

  const fullSourceBytes = sumFileSizes([opts.file])
  if (opts.json === true) {
    const jsonText = renderFor(match, opened?.unexpanded ?? [])
    emit(jsonText)
    recordReadStat('openapi_op', fullSourceBytes, jsonText, opts.operation)
  } else {
    const text = renderFor(match, opened?.unexpanded ?? [])
    emitGuarded(text, 'openapi-op')
    recordReadStat('openapi_op', fullSourceBytes, text, opts.operation)
  }
  return 0
}
