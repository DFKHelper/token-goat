/** Minimal in-house SpreadsheetML (.xlsx) reader. .xlsx is an OOXML zip-of-XML container exactly like .docx and .pptx, both of which this repo already reads with `fflate` plus the in-house XML parser through `ooxml_extract.ts`. Reading .xlsx the same way removes the only reason `exceljs` was ever installed: 55 packages, and the sole source of every deprecated package in the tree (`inflight`, `lodash.isequal`, `bluebird`, `unzipper`, old `glob`, `tmp`, `fs-extra`, plus eleven `lodash.*` micro-packages). The shapes produced here deliberately match what ExcelJS produced, because `cellText` and `cellFormula` in `xlsx_extract.ts` branch on them and are unchanged: a native `Date` for a date-formatted cell, `{ formula, result }` for a formula cell (whose `result` may itself be a `Date` or `{ error }`), `{ error }` for a directly-entered error cell, and a plain primitive otherwise with `text` carrying the display string. */

import { PLAIN_INTEGER } from './csv_query.js'
import { assertOoxmlWithinDeadline, decodeZipEntry, NotAnOfficeDocumentError, ooxmlPartBudget, ooxmlWorkDeadline, parseOoxmlPart, readOoxmlZip } from './ooxml_extract.js'

export interface ExcelCell {
  value: unknown
  text: string
  formula?: string
}

export interface ExcelRow {
  values: unknown[]
  eachCell: (opts: { includeEmpty: boolean }, cb: (cell: ExcelCell, colNumber: number) => void) => void
}

export interface ExcelWorksheet {
  name: string
  rowCount: number
  columnCount: number
  actualRowCount: number
  getRow: (r: number) => ExcelRow
  getCell: (addr: string) => ExcelCell
}

export interface ExcelWorkbook {
  worksheets: ExcelWorksheet[]
  getWorksheet: (name: string) => ExcelWorksheet | undefined
}

type XmlNode = Record<string, unknown>

const EMPTY_CELL: ExcelCell = Object.freeze({ value: null, text: '' })

/** The XML parser folds repeated sibling elements into an array and a lone one into an object. */
function asArray(val: unknown, keepEmpty = false): XmlNode[] {
  if (val === undefined || val === null) return []
  // An empty element parses to "" and a position-indexed list (shared strings, cell formats, cells) needs it as an empty node, or every later entry shifts down one.
  if (Array.isArray(val)) return val.flatMap((v) => (v !== null && typeof v === 'object' ? [v as XmlNode] : keepEmpty && v === '' ? [{}] : []))
  if (typeof val === 'object') return [val as XmlNode]
  return keepEmpty && val === '' ? [{}] : []
}

/** The tree with every element name cut to its local part, so `<x:workbook>` reads as `workbook`. ECMA-376 Part 1, 8.2 lets a producer pick any prefix for the SpreadsheetML namespace. Attribute keys (`@_`) and text keep their names. */
function stripElementPrefixes(val: unknown, depth = 0): unknown {
  if (val === null || typeof val !== 'object' || depth > 512) return val
  if (Array.isArray(val)) return val.map((v) => stripElementPrefixes(v, depth + 1))
  const out: XmlNode = {}
  for (const [key, child] of Object.entries(val as XmlNode)) {
    const colon = key.startsWith('@_') || key === '#text' ? -1 : key.indexOf(':')
    const name = colon < 0 ? key : key.slice(colon + 1)
    const next = stripElementPrefixes(child, depth + 1)
    const prior = Object.hasOwn(out, name) ? out[name] : undefined
    if (prior === undefined) Object.defineProperty(out, name, { value: next, enumerable: true, writable: true, configurable: true })
    else out[name] = [...(Array.isArray(prior) ? prior : [prior]), ...(Array.isArray(next) ? next : [next])]
  }
  return out
}

async function parsePart(xml: string): Promise<unknown> {
  return stripElementPrefixes(await parseOoxmlPart(xml))
}

/** Text content of an element. With `ignoreAttributes: false`, an element carrying an attribute (`<t xml:space="preserve"> a </t>`) parses to an object with a `#text` key rather than a bare string, so both shapes have to be handled or every whitespace-preserving run reads as empty. */
function textOf(node: unknown): string {
  if (node === undefined || node === null) return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number' || typeof node === 'boolean') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  const t = (node as XmlNode)['#text']
  return t === undefined ? '' : String(t)
}

function attr(node: XmlNode | undefined, name: string): string | undefined {
  if (node === undefined) return undefined
  const v = node[`@_${name}`]
  return v === undefined || v === null ? undefined : String(v)
}

/** An attribute by its local name under any prefix, for the relationship id a producer may bind to a prefix other than `r`. */
function attrByLocalName(node: XmlNode, local: string): string | undefined {
  for (const key of Object.keys(node)) if (key.startsWith('@_') && key.endsWith(`:${local}`)) return attr(node, key.slice(2))
  return undefined
}

function isTruthyAttr(v: string | undefined): boolean {
  return v === '1' || v === 'true'
}

/** Column letters of an A1 reference to a 1-based column index. `B2` -> 2. */
export function refToColumn(ref: string): number {
  let n = 0
  for (const ch of ref) {
    const code = ch.toUpperCase().charCodeAt(0)
    if (code < 65 || code > 90) break
    n = n * 26 + (code - 64)
  }
  return n
}

function refToRow(ref: string): number {
  const m = /(\d+)\s*$/.exec(ref)
  return m ? parseInt(m[1]!, 10) : 0
}

// The builtin number formats Excel reserves for dates and times, from the numFmt table of ECMA-376 Part 1 18.8.30 (the same ids SheetJS lists in its SSF table). 14-22 are the date/time set, 27-36 and 50-58 the East Asian and Thai date and time forms, 45-47 the elapsed-time set. Everything else builtin is numeric, currency, percent or text.
const BUILTIN_DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])

/** An elapsed-time format: the first bracketed `[h]`, `[m]` or `[s]` counts that unit past its clock limit (ECMA-376 Part 1 18.8.31), and the units after it say how much to print. */
export interface ElapsedFormat {
  unit: 'h' | 'm' | 's'
  /** Digits the leading unit is padded to: `[hh]` is two. */
  width: number
  minutes: boolean
  seconds: boolean
}

// Builtin id 46 is `[h]:mm:ss` (ECMA-376 Part 1 18.8.30), the only elapsed form with an id.
const BUILTIN_ELAPSED_FORMAT_CODES = new Map<number, string>([[46, '[h]:mm:ss']])

// One left-to-right pass so a quote, an escape or a padding pair is read before the letters inside it: `_R_S_D_-` pads with R, S, D and a hyphen, `*d` repeats a space, and neither is a date.
function stripLiterals(formatCode: string): string {
  return formatCode.replace(/"[^"]*"|\\.|[_*]./g, '')
}

/** The elapsed format a code describes, or undefined for any other. A bracket inside a quoted literal is text, so literals are stripped first. */
export function elapsedFormat(formatCode: string): ElapsedFormat | undefined {
  const stripped = stripLiterals(formatCode)
  const m = /\[(h+|m+|s+)\]/i.exec(stripped)
  if (m === null) return undefined
  const unit = m[1]![0]!.toLowerCase() as 'h' | 'm' | 's'
  const rest = stripped.slice(m.index + m[0].length)
  return {
    unit,
    width: m[1]!.length,
    minutes: unit === 'h' && /m/i.test(rest),
    seconds: unit !== 's' && /s/i.test(rest),
  }
}

/** A serial number as elapsed time: whole units from the leading bracket, the rest as clock fields, a minus sign for a negative span, rounded to the second. */
export function formatElapsed(serial: number, format: ElapsedFormat): string {
  const total = Math.round(Math.abs(serial) * 86400)
  const sign = serial < 0 && total > 0 ? '-' : ''
  const pad = (v: number, width: number): string => String(v).padStart(width, '0')
  if (format.unit === 's') return sign + pad(total, format.width)
  if (format.unit === 'm') return sign + pad(Math.floor(total / 60), format.width) + (format.seconds ? `:${pad(total % 60, 2)}` : '')
  const minutes = format.minutes ? `:${pad(Math.floor((total % 3600) / 60), 2)}` : ''
  const seconds = format.minutes && format.seconds ? `:${pad(total % 60, 2)}` : ''
  return sign + pad(Math.floor(total / 3600), format.width) + minutes + seconds
}

/** Whether a custom `formatCode` describes a date or time. Quoted literals, bracketed colour/locale/condition sections and backslash escapes are stripped first, because a literal `"May"` or a `[$-409]` locale tag would otherwise make a plain currency format read as a date. */
export function formatCodeIsDate(formatCode: string): boolean {
  if (elapsedFormat(formatCode) !== undefined) return true
  const stripped = stripLiterals(formatCode).replace(/\[[^\]]*\]/g, '')
  return /[ymdhs]/i.test(stripped)
}

/** Serial number to a UTC `Date`. Two epochs exist: the default 1900 mode where serial 1 is 1900-01-01, and 1904 mode (`workbookPr/@date1904`) where serial 0 is 1904-01-01. The 1900 mode also carries the Lotus 1-2-3 leap-year bug Excel keeps for compatibility: serial 60 is the non-existent 1900-02-29, so every serial from 61 up is one day ahead of the true count and has to be shifted back. Built from UTC because `formatDateCell` reads `getUTCHours()` and friends. */
export function serialToDate(serial: number, date1904: boolean): Date {
  if (date1904) return new Date(Date.UTC(1904, 0, 1) + Math.round(serial * 86400000))
  const adjusted = serial >= 61 ? serial - 1 : serial
  return new Date(Date.UTC(1899, 11, 31) + Math.round(adjusted * 86400000))
}

// A plain integer past 2^53 has no exact number, so the cell keeps the digits the file wrote; a date, a decimal or an exponent reads as before.
function numberToText(n: number, written: string): string {
  const own = written.trim()
  return PLAIN_INTEGER.test(own) && !Number.isSafeInteger(n) ? own : String(n)
}

interface StyleInfo {
  /** Per-`cellXfs` index: does this style format its cell as a date? */
  dateStyles: boolean[]
  /** Per-`cellXfs` index: the elapsed-time format of that style, when it has one. */
  elapsedStyles: Array<ElapsedFormat | undefined>
}

function parseStyles(xml: string | null, parsed: unknown): StyleInfo {
  if (xml === null || parsed === null || typeof parsed !== 'object') return { dateStyles: [], elapsedStyles: [] }
  const sheet = (parsed as XmlNode)['styleSheet']
  if (sheet === undefined || sheet === null || typeof sheet !== 'object') return { dateStyles: [], elapsedStyles: [] }
  const root = sheet as XmlNode

  const customDateFormats = new Set<number>()
  const elapsedById = new Map<number, ElapsedFormat>()
  for (const [id, code] of BUILTIN_ELAPSED_FORMAT_CODES) elapsedById.set(id, elapsedFormat(code)!)
  for (const fmt of asArray((root['numFmts'] as XmlNode | undefined)?.['numFmt'])) {
    const id = Number(attr(fmt, 'numFmtId'))
    const code = attr(fmt, 'formatCode')
    if (Number.isFinite(id) && code !== undefined && formatCodeIsDate(code)) customDateFormats.add(id)
    const elapsed = code === undefined ? undefined : elapsedFormat(code)
    if (Number.isFinite(id) && elapsed !== undefined) elapsedById.set(id, elapsed)
  }

  const dateStyles: boolean[] = []
  const elapsedStyles: Array<ElapsedFormat | undefined> = []
  for (const xf of asArray((root['cellXfs'] as XmlNode | undefined)?.['xf'], true)) {
    const id = Number(attr(xf, 'numFmtId') ?? '0')
    dateStyles.push(Number.isFinite(id) && (BUILTIN_DATE_FORMAT_IDS.has(id) || customDateFormats.has(id)))
    elapsedStyles.push(elapsedById.get(id))
  }
  return { dateStyles, elapsedStyles }
}

function parseSharedStrings(parsed: unknown): string[] {
  if (parsed === null || typeof parsed !== 'object') return []
  const sst = (parsed as XmlNode)['sst']
  if (sst === undefined || sst === null || typeof sst !== 'object') return []
  return asArray((sst as XmlNode)['si'], true).map((si) => {
    // A plain string is `<si><t>..</t></si>`; a rich-text one splits into `<si><r><t>..</t></r>..`. `<rPh>` phonetic runs also carry a `<t>` but are a pronunciation guide, not the cell's text, so the runs are read off `r` explicitly rather than by collecting every `t` in the subtree.
    if (si['t'] !== undefined) return textOf(si['t'])
    const runs = asArray(si['r'])
    if (runs.length > 0) return runs.map((r) => textOf(r['t'])).join('')
    return ''
  })
}

/** `rId3` -> the zip path of the part it points at, resolved relative to `xl/`. */
function parseWorkbookRels(parsed: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (parsed === null || typeof parsed !== 'object') return out
  const rels = (parsed as XmlNode)['Relationships']
  if (rels === undefined || rels === null || typeof rels !== 'object') return out
  for (const rel of asArray((rels as XmlNode)['Relationship'])) {
    const id = attr(rel, 'Id')
    const target = attr(rel, 'Target')
    if (id === undefined || target === undefined) continue
    // An absolute target is package-rooted, so it only loses its leading slash; a relative one resolves against the part's own folder, which for xl/workbook.xml is `xl/`.
    const normalized = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
    out.set(id, normalized)
  }
  return out
}

interface SheetData {
  cells: Map<number, Map<number, ExcelCell>>
  rowCount: number
  columnCount: number
  populatedRows: number
}

function buildCell(
  c: XmlNode,
  shared: string[],
  styles: StyleInfo,
  date1904: boolean,
): ExcelCell | null {
  const type = attr(c, 't') ?? 'n'
  const styleIdx = Number(attr(c, 's') ?? '-1')
  const isStyled = Number.isInteger(styleIdx) && styleIdx >= 0
  const elapsed = isStyled ? styles.elapsedStyles[styleIdx] : undefined
  const isDateStyle = isStyled && elapsed === undefined && styles.dateStyles[styleIdx] === true

  const hasV = c['v'] !== undefined
  const hasIs = c['is'] !== undefined
  const fNode = c['f']
  // A shared-formula follower (`<f t="shared" si="0"/>`) carries no formula text of its own. It still has a cached `<v>`, so it is read as a plain value rather than reported as a formula with an empty string, which would render as a bare `=` under --formulas.
  const formula = fNode === undefined ? '' : textOf(fNode)
  if (!hasV && !hasIs && formula === '') return null

  let raw: unknown
  let text: string
  if (type === 's') {
    const idx = Number(textOf(c['v']))
    const s = Number.isInteger(idx) ? (shared[idx] ?? '') : ''
    raw = s
    text = s
  } else if (type === 'inlineStr') {
    const isNode = c['is']
    const s =
      isNode !== undefined && isNode !== null && typeof isNode === 'object'
        ? (() => {
            const node = isNode as XmlNode
            if (node['t'] !== undefined) return textOf(node['t'])
            return asArray(node['r'])
              .map((r) => textOf(r['t']))
              .join('')
          })()
        : textOf(isNode)
    raw = s
    text = s
  } else if (type === 'str') {
    const s = textOf(c['v'])
    raw = s
    text = s
  } else if (type === 'd') {
    // ISO 8601 text (ECMA-376 Part 1 18.18.11) is not a serial number, so the numeric path read it as empty; the text is kept as written.
    const s = textOf(c['v']).trim()
    raw = s === '' ? null : s
    text = s
  } else if (type === 'b') {
    const b = textOf(c['v']).trim() === '1'
    raw = b
    text = b ? 'TRUE' : 'FALSE'
  } else if (type === 'e') {
    const e = textOf(c['v'])
    raw = { error: e }
    text = e
  } else {
    // A formula cell the producer never calculated (`<c><f>A1*2</f></c>`, no `<v>` at all, as openpyxl and other non-Excel writers emit) has no cached number. `Number('')` is 0, so reading it through the numeric path fabricated a literal 0 where the sheet holds no value; report it as empty instead.
    const vText = textOf(c['v'])
    const n = Number(vText)
    if (vText.trim() === '' || !Number.isFinite(n)) {
      raw = null
      text = ''
    } else if (elapsed !== undefined) {
      raw = n
      text = formatElapsed(n, elapsed)
    } else if (isDateStyle) {
      const d = serialToDate(n, date1904)
      // A number past what a Date holds (a phone number under a date format) has no date to show, so it stays the plain number.
      if (Number.isNaN(d.getTime())) {
        text = numberToText(n, vText)
        raw = text === String(n) ? n : text
      } else {
        raw = d
        text = d.toISOString()
      }
    } else {
      text = numberToText(n, vText)
      raw = text === String(n) ? n : text
    }
  }

  if (formula !== '') return { value: { formula, result: raw }, text, formula }
  return { value: raw, text }
}

function parseSheet(parsed: unknown, shared: string[], styles: StyleInfo, date1904: boolean): SheetData {
  const cells = new Map<number, Map<number, ExcelCell>>()
  let rowCount = 0
  let columnCount = 0
  let populatedRows = 0
  if (parsed === null || typeof parsed !== 'object') return { cells, rowCount, columnCount, populatedRows }
  const ws = (parsed as XmlNode)['worksheet']
  if (ws === undefined || ws === null || typeof ws !== 'object') return { cells, rowCount, columnCount, populatedRows }
  const sheetData = (ws as XmlNode)['sheetData']
  if (sheetData === undefined || sheetData === null || typeof sheetData !== 'object') {
    return { cells, rowCount, columnCount, populatedRows }
  }

  let fallbackRow = 0
  for (const row of asArray((sheetData as XmlNode)['row'])) {
    const declaredRow = Number(attr(row, 'r'))
    const rowIdx = Number.isInteger(declaredRow) && declaredRow > 0 ? declaredRow : fallbackRow + 1
    fallbackRow = rowIdx
    let fallbackCol = 0
    const rowCells = new Map<number, ExcelCell>()
    for (const c of asArray(row['c'], true)) {
      const ref = attr(c, 'r')
      const declaredCol = ref === undefined ? 0 : refToColumn(ref)
      const colIdx = declaredCol > 0 ? declaredCol : fallbackCol + 1
      fallbackCol = colIdx
      const cell = buildCell(c, shared, styles, date1904)
      if (cell === null) continue
      rowCells.set(colIdx, cell)
      if (colIdx > columnCount) columnCount = colIdx
    }
    if (rowCells.size === 0) continue
    cells.set(rowIdx, rowCells)
    populatedRows++
    // The row extent is the highest row that actually holds content. A trailing `<row/>` carrying only a style, or a row of styled-but-valueless cells, is not content: counting it would make every consumer scan past the real data.
    if (rowIdx > rowCount) rowCount = rowIdx
  }
  return { cells, rowCount, columnCount, populatedRows }
}

function makeWorksheet(name: string, data: SheetData): ExcelWorksheet {
  function getRow(r: number): ExcelRow {
    const rowCells = data.cells.get(r)
    return {
      get values(): unknown[] {
        const out: unknown[] = []
        if (rowCells !== undefined) for (const [col, cell] of rowCells) out[col] = cell.value
        return out
      },
      eachCell(opts, cb) {
        if (opts.includeEmpty) {
          // This row's own last populated column, not the sheet-wide maximum. ExcelJS, which this shim stands in for, walks a row out to its own width: on a sheet whose widest row has 9 columns, a 4-column row yields 4 cells, not 9. Using the sheet maximum handed every short row a tail of empty cells that the real library never emits. No caller passes includeEmpty today -- every consumer in xlsx_extract.ts passes false -- which is why nothing caught it, and is also why it would have been a trap for the first one that did.
          let maxCol = 0
          if (rowCells !== undefined) for (const c of rowCells.keys()) if (c > maxCol) maxCol = c
          for (let c = 1; c <= maxCol; c++) cb(rowCells?.get(c) ?? EMPTY_CELL, c)
          return
        }
        if (rowCells === undefined) return
        for (const col of [...rowCells.keys()].sort((a, b) => a - b)) cb(rowCells.get(col)!, col)
      },
    }
  }
  return {
    name,
    rowCount: data.rowCount,
    columnCount: data.columnCount,
    actualRowCount: data.populatedRows,
    getRow,
    getCell(addr: string): ExcelCell {
      return data.cells.get(refToRow(addr))?.get(refToColumn(addr)) ?? EMPTY_CELL
    },
  }
}

/** A part name as OPC compares it: ECMA-376 Part 2, 6.2.2.3, makes names case-insensitive, and some producers write a backslash for the folder separator. */
function partKey(name: string): string {
  return name.replaceAll('\\', '/').replace(/^\//, '').toLowerCase()
}

/** The archive's parts under their {@link partKey} names; when two names fold to one, the first stays. */
function foldPartNames(entries: Record<string, Uint8Array>): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>
  for (const [name, bytes] of Object.entries(entries)) {
    const key = partKey(name)
    if (out[key] === undefined) out[key] = bytes
  }
  return out
}

/** Reads a .xlsx file into the workbook shape `xlsx_extract.ts` consumes. The zip is opened through `readOoxmlZip`, which already carries the input size cap, the not-a-file guard, and the message shapes that stop a bare filename echoing the reader's home directory back at the caller -- rather than a second zip reader repeating all three. `deadline` defaults to a fresh `ooxmlWorkDeadline` so a caller that reads one workbook does not have to open a clock itself, but every caller that already has one for this document (xlsx_extract.ts's `loadWorkbook` sites) passes it down: two clocks over one document is twice the bound, which is the same class of defect as the loop below having had none. */
export async function readXlsxWorkbook(filePath: string, deadline: number = ooxmlWorkDeadline()): Promise<ExcelWorkbook> {
  const entries = foldPartNames(await readOoxmlZip(filePath, '.xlsx'))
  // Opened once here, for this document, and threaded through every decode below: the sheet loop's cost is set by how many `<sheet>` elements the workbook part declares, which no per-part or per-archive cap bounds.
  const budget = ooxmlPartBudget()

  const workbookXml = decodeZipEntry(entries, 'xl/workbook.xml', budget)
  // A zip that opens fine but holds no workbook part is not a spreadsheet. Answered with the same message a non-zip file gets, rather than letting a missing-part TypeError reach the CLI user.
  if (workbookXml === null) throw new NotAnOfficeDocumentError(`not a valid .xlsx file: ${filePath}`)

  const workbookRoot = await parsePart(workbookXml)
  const wbNode = (workbookRoot as XmlNode | null)?.['workbook']
  if (wbNode === undefined || wbNode === null || typeof wbNode !== 'object') {
    throw new NotAnOfficeDocumentError(`not a valid .xlsx file: ${filePath}`)
  }
  const wb = wbNode as XmlNode
  const date1904 = isTruthyAttr(attr(wb['workbookPr'] as XmlNode | undefined, 'date1904'))

  const relsXml = decodeZipEntry(entries, 'xl/_rels/workbook.xml.rels', budget)
  const rels = parseWorkbookRels(relsXml === null ? null : await parsePart(relsXml))

  const sharedXml = decodeZipEntry(entries, 'xl/sharedstrings.xml', budget)
  const shared = sharedXml === null ? [] : parseSharedStrings(await parsePart(sharedXml))

  const stylesXml = decodeZipEntry(entries, 'xl/styles.xml', budget)
  const styles = parseStyles(stylesXml, stylesXml === null ? null : await parsePart(stylesXml))

  const worksheets: ExcelWorksheet[] = []
  // Keyed on the resolved part rather than the `r:id`, because parseWorkbookRels is a plain rId -> target map and nothing in it requires distinct ids to name distinct parts: N `<sheet>` elements may all resolve to one `worksheets/sheet1.xml`, and each used to be decoded, parsed and retained again as its own cell Map. The duplicate sheet is not dropped the way pptx_extract.ts's slide dedup drops a repeated `<p:sldId>` -- the `<sheet>` entries carry distinct names and getWorksheet(name) must still find every one of them -- so the second name gets its own worksheet view over the SAME parsed SheetData.
  const parsedByPart = new Map<string, SheetData>()
  for (const sheet of asArray((wb['sheets'] as XmlNode | undefined)?.['sheet'])) {
    const name = attr(sheet, 'name') ?? ''
    const rid = attr(sheet, 'r:id') ?? attr(sheet, 'relationshipId') ?? attrByLocalName(sheet, 'id')
    // Resolved through the rels part, never by assuming `xl/worksheets/sheetN.xml` matches the workbook's sheet order: producers other than Excel itself do not guarantee that naming.
    const partPath = rid === undefined ? undefined : rels.get(rid)
    const cached = partPath === undefined ? undefined : parsedByPart.get(partPath)
    if (cached !== undefined) {
      worksheets.push(makeWorksheet(name, cached))
      continue
    }
    // Before the parse, not after it: the parse is what the clock is here to bound, and a workbook declaring thousands of sheets otherwise spends the whole 60 s budget's worth of work and more before anything looks at a clock at all.
    assertOoxmlWithinDeadline(deadline, 'Narrow the read to specific sheets with xlsx-head, or use a smaller workbook.')
    const sheetXml = partPath === undefined ? null : decodeZipEntry(entries, partKey(partPath), budget)
    const data: SheetData =
      sheetXml === null
        ? { cells: new Map(), rowCount: 0, columnCount: 0, populatedRows: 0 }
        : parseSheet(await parsePart(sheetXml), shared, styles, date1904)
    if (partPath !== undefined) parsedByPart.set(partPath, data)
    worksheets.push(makeWorksheet(name, data))
  }

  return {
    worksheets,
    getWorksheet: (name: string) => worksheets.find((ws) => ws.name === name),
  }
}
