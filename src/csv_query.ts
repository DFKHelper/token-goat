/** Narrow CSV projection/filter for `token-goat csv-query`, so a multi-thousand row CSV never needs a full `Read` just to answer "what's in column X where Y = Z". Deliberately no query language beyond column projection + one equality filter -- matches the project's "no premature abstraction" bar. */

import { displaySafeText } from './paths.js'
// A whole number written in plain digits: a minus at most, no point, no exponent, no leading zero.
export const PLAIN_INTEGER = /^-?(0|[1-9]\d*)$/
import { compileGuardedRegexCached } from './regex_guard.js'

import { parse } from 'csv-parse/sync'

import { headElidedNotice } from './query_notices.js'
import { filtersFilteredToEmptyNotice } from './filter_notice.js'
import { echoedValue } from './hint_suggestion_guard.js'

export type CsvWhereOp = '=' | '!=' | '>' | '<' | '>=' | '<=' | '~='

export interface CsvWhere {
  column: string
  op: CsvWhereOp
  value: string
}

export interface CsvQueryOptions {
  columns?: string[]
  wheres?: CsvWhere[]
  head?: number
  delimiter?: string
  noHeader?: boolean
}

/** Tried in this order, and the first one that parses the sample into a consistent table wins. Comma leads because it is the documented default and the one this format is named after: sniffing exists to recognise the tab/semicolon/pipe files where comma separates nothing, not to overrule a comma file that already parses cleanly. */
const DELIMITER_CANDIDATES = [',', '\t', ';', '|'] as const

/** How many rows of the sample each candidate is judged on. Enough for a ragged parse to show itself, few enough that sniffing stays cheap on a large file. */
const DELIMITER_SAMPLE_ROWS = 5

/** Sniffs the field delimiter by PARSING the sample with each candidate and keeping the first that yields a consistent, multi-column table -- never by counting characters in the raw first line. Counting cannot tell a separator from the same character sitting inside a quoted field, and the first line is the header, which is exactly where a compound name lands. Two real failures, both from a plain comma-separated file: a header of `"model;year;trim",price` has two semicolons against one comma, so `;` won and the file did not parse AT ALL (`Invalid Closing Quote`); a header of `a|b|c,description` has two pipes against one comma, so `|` won and the file quietly became three columns with `description` no longer addressable. The second is the dangerous one -- it produced a table, just the wrong one. A candidate that throws is not the delimiter, and neither is one that leaves the sample ragged or collapses it to a single column: under the true delimiter every row of a CSV has the same field count, and under a character that is merely PRESENT in the data it generally does not. Where two candidates both parse cleanly the file is genuinely ambiguous from its bytes alone, and order decides; `--delimiter` is the escape hatch and is what the error message points at. */
export function detectDelimiter(content: string): string {
  // The sample is bounded by the parser's own `to`, which stops reading once that many records are complete; a character cut ends mid-record whenever it lands in a wide row or inside a quoted field that spans lines, and the half record throws under the true delimiter and flips detection to a comma.
  if (content.trim() === '') return ','

  for (const cand of DELIMITER_CANDIDATES) {
    let rows: string[][]
    try {
      // `relax_column_count` is deliberately NOT passed here, unlike in parseRecords below. That is the whole test: with it, a ragged parse is quietly smoothed into a table and every candidate looks plausible; without it, csv-parse throws `Invalid Record Length` and the candidate eliminates itself. Quote handling stays the same as parseRecords so a candidate is judged on the parse the file would really get.
      rows = parse(content, { columns: false, skip_empty_lines: true, trim: true, delimiter: cand, bom: true, relax_quotes: true, to: DELIMITER_SAMPLE_ROWS }) as string[][]
    } catch {
      continue
    }
    // Surviving the parse leaves only one way to be wrong: a character absent from the sample splits nothing, and one column means this was never a separator here.
    if ((rows[0]?.length ?? 0) < 2) continue
    return cand
  }

  return ','
}

function parseRecords(content: string, opts: { delimiter?: string; noHeader?: boolean }): { records: Array<Record<string, string>>; columns: string[] } {
  const delimiter = opts.delimiter ?? detectDelimiter(content)
  if (opts.noHeader === true) {
    // relax_column_count so a single short or long row is filled/trimmed to the widest shape rather than aborting the whole file (the default CSV_RECORD_INCONSISTENT_FIELDS_LENGTH). relax_quotes preserves unescaped quotes in field values (e.g. 16" wheels).
    const rows = parse(content, { columns: false, skip_empty_lines: true, trim: true, delimiter, bom: true, relax_column_count: true, relax_quotes: true }) as string[][]
    // Names come from the widest row and short rows are padded, so a short first row cannot drop columns.
    const width = rows.reduce((max, row) => Math.max(max, row.length), 0)
    const columns = Array.from({ length: width }, (_, i) => `col${i + 1}`)
    return { records: rows.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i] ?? '']))), columns }
  }
  // Two columns sharing a header name collapse to one key under `columns: true`, and the profile then reads as complete with a column silently gone. The tool's object-keyed model genuinely cannot carry both, so refuse and name the collision rather than drop it. Detected from the raw header before parsing, so it fires on a header-only file too.
  const header = csvHeader(content, { ...opts, delimiter })
  const dupes = header.filter((name, i) => name !== '' && header.indexOf(name) !== i)
  if (dupes.length > 0) {
    const unique = [...new Set(dupes)]
    throw new Error(
      `duplicate column ${unique.length === 1 ? 'name' : 'names'} in header: ${unique.join(', ')} — ` +
        `rename the duplicates or pass --no-header to address columns positionally as col1, col2, …`,
    )
  }
  // relax_column_count: a ragged row omits its missing trailing keys (read back as '') instead of aborting the file; an over-long row's extra fields past the header are dropped. relax_quotes: unescaped quotes inside values are preserved instead of failing with Invalid Opening Quote.
  const records = parse(content, { columns: () => header, skip_empty_lines: true, trim: true, delimiter, bom: true, relax_column_count: true, relax_quotes: true }) as Array<Record<string, string>>
  // The header line, not the first record's keys: a short first data row omits its trailing keys.
  return { records, columns: header }
}

/** A blank header cell names no column, and every blank one shares the key '' under an object-keyed record, so their values overwrite each other. Each gets its 1-based column position as `colN`, the same naming --no-header uses; a name a real header already holds (or an earlier synthesized one) gets a trailing underscore until it is free, so a synthesized name can never collide with a real one. */
function nameBlankHeaders(raw: string[]): string[] {
  const taken = new Set(raw.filter((name) => name !== ''))
  return raw.map((name, i) => {
    if (name !== '') return name
    let synth = `col${i + 1}`
    while (taken.has(synth)) synth += '_'
    taken.add(synth)
    return synth
  })
}

/** Resolve the real header column names, even when the file has zero data rows. `parseRecords`'s `columns: true` mode returns an EMPTY records array for a header-only CSV -- there is nothing to `Object.keys()` a header out of, which is what `queryCsv`'s `allColumns` deliberately still does (its emptiness is how the CLI layer detects "no data rows" and prints a friendly message instead of an empty table -- see read_commands.ts's runCsvQuery). But that same emptiness was also being used as the sole "does this column exist" check for `--columns`/`--where`: a spec naming a column that is honestly present in the header line -- just with zero data rows to show for it -- threw a misleading `unknown column: X (available: )`, as if the column itself didn't exist, rather than either working (returning the correctly-empty result) or falling into the same friendly "no data rows" message. This resolves the REAL header (independent of whether any data rows exist) so `--columns`/`--where` validation can tell "genuinely absent from this file" apart from "present, just nothing to show". `noHeader` files have no header line to recover (their `colN` names are synthesized from data-row cell counts, which zero rows can't supply either) -- `[]` there is the honest answer, not a gap to paper over. */
function csvHeader(content: string, opts: { delimiter?: string; noHeader?: boolean }): string[] {
  if (opts.noHeader === true) return []
  const delimiter = opts.delimiter ?? detectDelimiter(content)
  try {
    const rows = parse(content, { columns: false, skip_empty_lines: true, trim: true, delimiter, bom: true, to: 1, relax_quotes: true }) as string[][]
    return nameBlankHeaders(rows[0] ?? [])
  } catch {
    return []
  }
}

export interface CsvQueryResult {
  header: string[]
  rows: string[][]
  totalRows: number
  /** Data rows present in the file before any --where filtering, so the CLI layer can tell "this filter matched nothing" apart from "this file has no data rows" -- totalRows alone is 0 in both cases. */
  preFilterRows: number
  /** For each column an order comparison (`>`, `<`, `>=`, `<=`) read with a number, how many non-empty cells were no number and so were compared as text; empty when every such cell was a number. */
  textCompared: Array<{ column: string; count: number }>
}

/** A first line `sep=;` is what Excel writes to name the separator; it is not the header. Returns the content without it and the separator it named, or the content as it was. */
function splitSepLine(content: string): { content: string; delimiter?: string } {
  const m = /^\uFEFF?sep=([^\r\n"])\r?\n/.exec(content)
  return m === null ? { content } : { content: content.slice(m[0].length), delimiter: m[1] as string }
}

// The column-capture excludes = < > ~ outright (they can each start a real single-char operator, so a naive split must stop there and defer to resolveWhereColumn below). A bare '!' or '~' is different: neither is a valid standalone operator on its own -- only '!=' and '~=' are -- so each is only excluded when immediately followed by '=' -- this lets a column literally named e.g. 'wow!thing' or 'temp~F' parse directly instead of hard-failing with no operator match at all.
const WHERE_SPEC_RE = /^((?:[^=<>~!]|!(?!=)|~(?!=))+)(!=|~=|>=|<=|=|>|<)(.*)$/

/** Parses `col=value`/`col!=value`/`col>value`/`col<value`/`col>=value`/`col<=value`/`col~=regex` specs from repeatable `--where` flags into structured filters, ANDed together by queryCsv. */
export function parseWhereSpecs(specs: string[] | undefined): CsvWhere[] | undefined {
  if (specs === undefined || specs.length === 0) return undefined
  return specs.map((spec) => {
    const m = WHERE_SPEC_RE.exec(spec)
    if (!m) throw new Error(`invalid --where spec: ${spec} (expected col=value, col!=value, col>value, col<value, col>=value, or col<=value, or col~=regex)`)
    const op = m[2] as CsvWhereOp
    const value = m[3] as string
    // A numeric comparison with an empty right-hand side (e.g. a spec typo like "price>" with nothing after the operator) would otherwise reach matchesWhere as { op: '>', value: '' }, where Number('') === 0 silently turns it into "price > 0" instead of surfacing the typo -- the same blank-value trap matchesWhere already guards against for a blank cell.
    if ((op === '>' || op === '<' || op === '>=' || op === '<=') && value.trim() === '') {
      throw new Error(`invalid --where spec: ${spec} (missing comparison value after ${echoedValue(op)})`)
    }
    // Up front, so a pattern that cannot compile or that would stall says so once with a reason, rather than silently matching no row once per row. matchesWhere re-checks because it is the only place the value is actually used, and a CsvWhere can be built without going through here.
    if (op === '~=') {
      const guarded = compileGuardedRegexCached(value)
      if (!guarded.ok) throw new Error(`invalid --where spec: ${spec} (the pattern ${guarded.reason})`)
    }
    return { column: (m[1] as string).trim(), op, value }
  })
}

/** `WHERE_SPEC_RE`'s column capture excludes `= < > ~ !` outright, so it always stops at the FIRST operator-class character in the spec -- a column literally named e.g. `a<b` can never be parsed correctly (`a<b=x` always splits as column `a`, op `<`, value `b=x`, even when a genuine `a<b` column exists and was the intended target). Re-checks the naive split against the real header: reconstructs the raw spec text from `where`'s own fields (invertible, since parseWhereSpecs never drops characters from column, op, or value) and looks for a LONGER header entry that is a prefix of that raw text with a remainder that still parses as a valid `op value` pair. The longest such header entry wins, so an unambiguous shorter column (e.g. `a`) only loses to a genuine longer column (e.g. `a<b`) that is actually present in this file's header -- never to an arbitrary substring. */
function resolveWhereColumn(where: CsvWhere, allColumns: string[]): CsvWhere {
  const rawSpec = where.column + where.op + where.value
  let best: CsvWhere = where
  for (const col of allColumns) {
    if (col.length <= best.column.length) continue
    if (!rawSpec.startsWith(col)) continue
    const rest = rawSpec.slice(col.length)
    const m = /^(!=|~=|>=|<=|=|>|<)(.*)$/.exec(rest)
    if (m) {
      best = { column: col, op: m[1] as CsvWhereOp, value: m[2] as string }
    }
  }
  return best
}

// An amount as a spreadsheet prints it: brackets or a minus for a negative, one currency sign, then digits with commas at every third digit (so 1,5 is a decimal comma and no amount) and an optional fraction.
const AMOUNT_RE = /^(\()?([-+])?\p{Sc}?([-+])?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(\))?$/u

/** The number a cell or a filter value stands for, or null when it is not one: a plain number as Number reads it, else an amount with a currency sign, a leading minus, brackets or thousands commas. */
function cellNumber(raw: string): number | null {
  const text = raw.trim()
  if (text === '') return null
  const plain = Number(text)
  if (!Number.isNaN(plain)) return plain
  const m = AMOUNT_RE.exec(text)
  if (m === null) return null
  const bracketed = m[1] !== undefined
  if (bracketed !== (m[5] !== undefined)) return null
  if (m[2] !== undefined && m[3] !== undefined) return null
  const negative = m[2] === '-' || m[3] === '-'
  if (bracketed && negative) return null
  const magnitude = Number((m[4] as string).replaceAll(',', ''))
  return bracketed || negative ? -magnitude : magnitude
}

function matchesWhere(row: Record<string, string>, where: CsvWhere): boolean {
  const cell = row[where.column] ?? ''
  switch (where.op) {
    case '=':
      return cell === where.value
    case '!=':
      return cell !== where.value
    case '~=': {
      // Guarded rather than compiled directly: `--where` comes off a command line, and a pattern that backtracks unboundedly would run once per row with no way to interrupt it. A refused pattern matches nothing rather than stalling; runCsvQuery rejects it up front, so this is the belt to that braces.
      const guarded = compileGuardedRegexCached(where.value)
      return guarded.ok && guarded.re.test(cell)
    }
    case '>':
    case '<':
    case '>=':
    case '<=': {
      // `Number('')` is 0, not NaN, so a blank cell would otherwise be silently coerced to the literal value 0 and wrongly match filters like `col<10` or `col>-1`. Treat a blank cell as "no value" -- it never satisfies a numeric comparison -- unless the cell is genuinely the string "0" (which is non-blank and compares normally below).
      if (cell.trim() === '') return false
      // Two plain integers compare as integers: as numbers, ids past 2^53 round onto each other and the order is wrong.
      const cellText = cell.trim()
      const valText = where.value.trim()
      if (PLAIN_INTEGER.test(cellText) && PLAIN_INTEGER.test(valText)) {
        const a = BigInt(cellText)
        const b = BigInt(valText)
        return where.op === '>' ? a > b : where.op === '<' ? a < b : where.op === '>=' ? a >= b : a <= b
      }
      const cellNum = cellNumber(cell) ?? Number.NaN
      const valNum = cellNumber(where.value) ?? Number.NaN
      const useNum = !Number.isNaN(cellNum) && !Number.isNaN(valNum)
      const lhs: number | string = useNum ? cellNum : cell
      const rhs: number | string = useNum ? valNum : where.value
      switch (where.op) {
        case '>':
          return lhs > rhs
        case '<':
          return lhs < rhs
        case '>=':
          return lhs >= rhs
        case '<=':
          return lhs <= rhs
      }
    }
  }
}

export function queryCsv(source: string, options: CsvQueryOptions): CsvQueryResult {
  const sep = splitSepLine(source)
  const content = sep.content
  const opts: CsvQueryOptions = sep.delimiter !== undefined && options.delimiter === undefined ? { ...options, delimiter: sep.delimiter } : options
  const { records, columns: allHeader } = parseRecords(content, opts)

  // allColumns stays [] for a header-only (zero data row) file with no explicit --columns -- that emptiness is what tells the CLI layer to print "No data rows found" instead of an empty table (see read_commands.ts's runCsvQuery). realHeader is the true header column list regardless of data-row count, used only to validate that a --columns/--where name is genuinely known -- see csvHeader's doc comment for why the two must not be conflated.
  const allColumns = records.length > 0 ? allHeader : []
  const realHeader = records.length > 0 ? allColumns : csvHeader(content, opts)
  const columns = opts.columns && opts.columns.length > 0 ? opts.columns : allColumns

  for (const c of columns) {
    if (!realHeader.includes(c)) {
      throw new Error(`unknown column: ${c} (available: ${listColumnNames(realHeader)})`)
    }
  }
  // Cells are trimmed by the parser, so an equal or not-equal value is trimmed too; the value is cut after the column is resolved because the raw spec text feeds that resolution.
  const wheres = (opts.wheres ?? []).map((w) => resolveWhereColumn(w, realHeader)).map((w) => (w.op === '=' || w.op === '!=' ? { ...w, value: w.value.trim() } : w))

  for (const w of wheres) {
    if (!realHeader.includes(w.column)) {
      throw new Error(`unknown column: ${w.column} (available: ${listColumnNames(realHeader)})`)
    }
  }

  let filtered = records
  if (wheres.length > 0) {
    filtered = records.filter((r) => wheres.every((w) => matchesWhere(r, w)))
  }

  const totalRows = filtered.length
  const limited = opts.head !== undefined ? filtered.slice(0, opts.head) : filtered
  const rows = limited.map((r) => columns.map((c) => r[c] ?? ''))

  // Counted over every data row of the column, so the figure does not move with --head or another filter.
  const textCompared: Array<{ column: string; count: number }> = []
  for (const w of wheres) {
    if (w.op !== '>' && w.op !== '<' && w.op !== '>=' && w.op !== '<=') continue
    if (cellNumber(w.value) === null || textCompared.some((t) => t.column === w.column)) continue
    const count = records.reduce((n, r) => {
      const cell = r[w.column] ?? ''
      return cell.trim() !== '' && cellNumber(cell) === null ? n + 1 : n
    }, 0)
    if (count > 0) textCompared.push({ column: w.column, count })
  }

  return { header: columns, rows, totalRows, preFilterRows: records.length, textCompared }
}

export function quoteCsvCell(cell: string): string {
  // RFC 4180: quote cells containing comma, double quote, or a line break -- CR, LF, or CRLF, not just LF. A bare \r left unquoted corrupts terminal rendering (it overwrites the start of the line) and is unsafe to round-trip through strict RFC 4180 parsers. Escape embedded quotes by doubling them.
  if (cell.includes(',') || cell.includes('"') || cell.includes('\n') || cell.includes('\r')) {
    return `"${cell.replace(/"/g, '""')}"`
  }
  return cell
}

/** A `--columns` value read as one CSV line, so a name holding a comma is quoted as `"last, first"`; an unquoted list splits at commas as before, and a value the CSV parser refuses falls back to that plain split. */
export function parseColumnList(text: string): string[] {
  let names: string[]
  try {
    const rows = parse(text, { columns: false, skip_empty_lines: true, trim: true, relax_quotes: true, relax_column_count: true }) as string[][]
    names = rows[0] ?? []
  } catch {
    names = text.split(',')
  }
  return names.map((c) => c.trim()).filter(Boolean)
}

/** Column names for an "available" list, each quoted when it holds a comma or quote so the list can be copied into `--columns`. */
export function listColumnNames(names: string[]): string {
  return names.map(quoteCsvCell).join(', ')
}

export function formatCsvTable(result: CsvQueryResult, activeFilters: string[] = []): string {
  const lines = [
    result.header.map(quoteCsvCell).join(','),
    ...result.rows.map((r) => r.map(quoteCsvCell).join(','))
  ]
  if (result.totalRows > result.rows.length) {
    lines.push(headElidedNotice(result.totalRows - result.rows.length, 'row'))
  }
  // A --where that matched nothing rendered as a bare header line, byte-identical to a file that has no data at all -- except the latter gets its own "No data rows found" message and this silently read as a definitive answer about the file. Checked on totalRows (post-where, pre-head) so a --head 0 keeps the elision line above instead of claiming the filter emptied the result. Shared here rather than in each CLI wrapper so xlsx-query gets the same notice as csv-query.
  if (result.totalRows === 0 && result.preFilterRows > 0) {
    lines.push(filtersFilteredToEmptyNotice(result.preFilterRows, activeFilters, 'data row', 'data rows'))
  }
  return lines.join('\n')
}

export interface CsvColumnProfile {
  name: string
  inferredType: 'number' | 'date' | 'string'
  nullCount: number
  distinctCount: number
  min?: string
  max?: string
  topValues?: Array<{ value: string; count: number }>
}

// Date.parse alone accepts text such as "SKU-1044" (V8 reads a trailing number as a date), so a value must also be shaped like ISO year-first, numeric day/month/year, or a month name beside a four-digit year.
const DATE_FORM_RE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T ].*)?|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}(?:[T ].*)?|[A-Za-z]{3,9}\.? \d{1,2},? \d{4}(?: .*)?|\d{1,2} [A-Za-z]{3,9}\.?,? \d{4}(?: .*)?)$/
function looksLikeDate(v: string): boolean {
  return DATE_FORM_RE.test(v.trim()) && !Number.isNaN(Date.parse(v))
}

/** Per-column type inference + null/distinct counts + min/max (or top values for low-cardinality columns), so an agent can understand a CSV's shape without reading every row. */
export function profileCsv(source: string, options: { delimiter?: string; noHeader?: boolean } = {}): CsvColumnProfile[] {
  const sep = splitSepLine(source)
  const content = sep.content
  const opts = sep.delimiter !== undefined && options.delimiter === undefined ? { ...options, delimiter: sep.delimiter } : options
  const { records, columns: allHeader } = parseRecords(content, opts)
  // Deliberately [] on zero data rows (not the real header): an empty result here is what tells the CLI layer to print "No data rows found" instead of a header with no stats to show (see read_commands.ts's runCsvProfile and queryCsv's allColumns doc comment above).
  const columns = records.length > 0 ? allHeader : []

  return columns.map((col) => {
    const values = records.map((r) => r[col] ?? '')
    const nullCount = values.filter((v) => v.trim() === '').length
    const nonEmpty = values.filter((v) => v.trim() !== '')
    const distinct = new Set(nonEmpty)
    const isNumber = nonEmpty.length > 0 && nonEmpty.every((v) => v.trim() !== '' && !Number.isNaN(Number(v)))
    const isDate = !isNumber && nonEmpty.length > 0 && nonEmpty.every(looksLikeDate)
    const inferredType: CsvColumnProfile['inferredType'] = isNumber ? 'number' : isDate ? 'date' : 'string'

    const profile: CsvColumnProfile = { name: col, inferredType, nullCount, distinctCount: distinct.size }

    if (nonEmpty.length > 0) {
      if (isNumber) {
        // The cell as written, not the number it reads as: String(Number('00501')) is '501', and a ZIP code or an id with a leading zero is a label.
        const byValue = [...nonEmpty].sort((a, b) => Number(a) - Number(b))
        profile.min = byValue[0] as string
        profile.max = byValue[byValue.length - 1] as string
      } else if (isDate) {
        // A plain lexicographic sort on the raw date strings (the string-column path below) silently swaps min/max whenever lexicographic and chronological order diverge, e.g. non-zero-padded "10/1/2026" sorts before "9/1/2026" as a string. Sort by parsed timestamp instead, keeping the original string as the reported value.
        const sorted = [...nonEmpty].sort((a, b) => Date.parse(a) - Date.parse(b))
        profile.min = sorted[0] as string
        profile.max = sorted[sorted.length - 1] as string
      } else {
        const sorted = [...nonEmpty].sort()
        profile.min = sorted[0] as string
        profile.max = sorted[sorted.length - 1] as string
      }
    }
    if (distinct.size > 0 && distinct.size <= 10) {
      const counts = new Map<string, number>()
      for (const v of nonEmpty) counts.set(v, (counts.get(v) ?? 0) + 1)
      profile.topValues = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count }))
    }
    return profile
  })
}

export function formatCsvProfile(profiles: CsvColumnProfile[], judge: (column: string, value: string) => string = (_column, value) => value): string {
  return profiles
    .map((p) => {
      // Every one of these comes out of the file, and this summary is prose, not CSV: a cell holding a newline would otherwise end the line and start one that reads exactly like a column of token-goat's own. Escaped rather than dropped, so the value is still shown.
      const lines = [
        `${displaySafeText(p.name)}  (${p.inferredType})`,
        `  nulls: ${p.nullCount}  distinct: ${p.distinctCount}`,
      ]
      // Each shown value is judged with its column name, so a plain value under `password` is hidden.
      const judged = (value: string): string => displaySafeText(judge(p.name, value))
      if (p.min !== undefined) lines.push(`  range: ${judged(p.min)} .. ${judged(p.max ?? '')}`)
      if (p.topValues !== undefined) lines.push(`  values: ${p.topValues.map((t) => `${judged(t.value)} (${t.count})`).join(', ')}`)
      return lines.join('\n')
    })
    .join('\n\n')
}
