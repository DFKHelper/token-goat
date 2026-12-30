/** Word (.docx) narrow-slice reader. Body text lives at `word/document.xml`, a `w:document > w:body` tree of paragraphs (`w:p`), each holding runs (`w:r`) of text (`w:t`). A paragraph is a heading when its `w:pPr.w:pStyle.@_w:val` matches `HeadingN`/`Heading N`/`Title` (the exact style ID Word writes depends on the template, so both forms are checked). */

import { displaySafeText } from './paths.js'
import { collectElements, collectParagraphTexts, collectTextRuns, decodeZipEntry, dropAlternateContentFallbacks, inlineMathRuns, NotAnOfficeDocumentError, ooxmlPartBudget, type OoxmlPartBudget, parseOoxmlPart, readOoxmlZip, rewriteTags } from './ooxml_extract.js'

interface ParagraphLike {
  'w:pPr'?: { 'w:pStyle'?: { '@_w:val'?: string } }
}

export interface DocxHeading {
  level: number
  text: string
}

export interface DocxTable {
  tableIndex: number
  rowCount: number
  colCount: number
  rows: string[][]
}

function paragraphStyleVal(p: unknown): string | undefined {
  return (p as ParagraphLike)['w:pPr']?.['w:pStyle']?.['@_w:val']
}

function gridSpanOf(tc: unknown): number {
  const raw = (tc as { 'w:tcPr'?: { 'w:gridSpan'?: { '@_w:val'?: string } } })['w:tcPr']?.['w:gridSpan']?.['@_w:val']
  const n = raw === undefined ? 1 : parseInt(String(raw), 10)
  // Bounded so a hostile w:val cannot allocate millions of cells; Word itself caps a table at 63 columns.
  return Number.isFinite(n) && n > 1 ? Math.min(n, 64) : 1
}

/** The English style ids Word writes in a template that is not localized; used for a style id the document's own styles part does not define. */
function headingLevelOfId(styleVal: string | undefined): number | null {
  if (styleVal === undefined) return null
  if (/^title$/i.test(styleVal)) return 1
  const m = /^heading\s*(\d)$/i.exec(styleVal)
  return m?.[1] !== undefined ? parseInt(m[1], 10) : null
}

interface StyleRow {
  name: string | undefined
  outline: number | null
  basedOn: string | undefined
}

function attrVal(node: unknown, tag: string): string | undefined {
  const v = (node as Record<string, { '@_w:val'?: unknown } | undefined>)[tag]?.['@_w:val']
  return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined
}

/** Heading level of each paragraph style id in `word/styles.xml` (ECMA-376 part 1, 17.7): a built-in name ("heading N", "Title" are stored under those names whatever the UI language), else the style's `w:outlineLvl` (0-8 is level 1-9, 9 is body text), else the style it is `w:basedOn`. The map holds a null for a defined style that is no heading, so the id fallback applies only to an id the part does not define. */
function headingLevelsByStyleId(stylesPart: unknown): Map<string, number | null> {
  const rows = new Map<string, StyleRow>()
  for (const s of collectElements(stylesPart, 'w:style')) {
    const id = (s as { '@_w:styleId'?: unknown })['@_w:styleId']
    if (typeof id !== 'string' || (s as { '@_w:type'?: unknown })['@_w:type'] !== 'paragraph') continue
    const pPr = (s as { 'w:pPr'?: unknown })['w:pPr']
    const outline = pPr !== undefined && pPr !== null && typeof pPr === 'object' ? Number.parseInt(attrVal(pPr, 'w:outlineLvl') ?? '', 10) : Number.NaN
    rows.set(id, { name: attrVal(s, 'w:name'), outline: Number.isInteger(outline) ? outline : null, basedOn: attrVal(s, 'w:basedOn') })
  }
  const resolve = (id: string, depth: number): number | null => {
    const row = rows.get(id)
    if (row === undefined || depth > 16) return null
    const m = row.name !== undefined ? /^heading\s*([1-9])$/i.exec(row.name) : null
    if (m?.[1] !== undefined) return parseInt(m[1], 10)
    if (row.name !== undefined && /^title$/i.test(row.name)) return 1
    if (row.outline !== null) return row.outline >= 0 && row.outline <= 8 ? row.outline + 1 : null
    return row.basedOn !== undefined ? resolve(row.basedOn, depth + 1) : null
  }
  const out = new Map<string, number | null>()
  for (const id of rows.keys()) out.set(id, resolve(id, 0))
  return out
}

/** A tab in Word is not text: it is an empty `<w:tab/>` element sitting between `<w:t>` runs (`Section 1.<w:tab/>Definitions.`), and a line break inside a paragraph is `<w:br/>` (`<w:cr/>` the legacy form) the same way. The parse folds same-name siblings into one array per name, so once the part is a tree the element's position among the runs is gone -- `<w:t>A</w:t><w:tab/><w:t>B</w:t>` arrives as `{'w:t': ['A', 'B'], 'w:tab': ''}` -- and every reader glued the words on either side together. Rewriting each into a `<w:t>` run holding the character BEFORE the parse makes it a same-name sibling of the text it sits between, and those the parse does keep in order. Only the bare `<w:tab/>` is a tab character; `<w:tab w:val=".." w:pos=".."/>` under `w:tabs` is a tab-stop definition and always carries attributes. */
export function inlineRunSeparators(xml: string): string {
  return xml.replace(/<w:tab\s*\/>/g, '<w:t>\t</w:t>').replace(/<w:noBreakHyphen\s*\/>/g, '<w:t>-</w:t>').replace(/<w:(?:br|cr)(?:\s[^/<>]*)?\/>/g, '<w:t>\n</w:t>')
}

// Wingdings code points Word's Symbol dialog offers for ticks and boxes (ECMA-376 Part 1, 17.3.3.30 `w:sym`, `w:char` is the code point, 0xF000 added for a symbol font): 0xFC tick, 0xFB cross, 0xFE box with tick, 0xFD box with cross, 0xA8 empty box. Other symbols stay unprinted.
const WINGDINGS_MARKS: Record<number, string> = { 0xfc: '\u2713', 0xfb: '\u2717', 0xfe: '\u2611', 0xfd: '\u2612', 0xa8: '\u2610' }

/** A check box and a Wingdings mark are not text either: a legacy form-field check box is a `<w:checkBox>` inside a `fldChar`'s `ffData` (ECMA-376 Part 1, 17.16.5.7; ticked when `w:checked` is present and not off, else by `w:default`), and a tick or cross is an empty `<w:sym w:font="Wingdings" w:char="F0FC"/>`. Each becomes a `<w:t>` run holding its glyph before the parse, as inlineRunSeparators does for a tab. */
export function inlineCheckMarks(xml: string): string {
  const isOn = (v: string | undefined): boolean => v === undefined || /^(?:1|true|on)$/i.test(v)
  return inlineCheckBoxFields(xml, isOn).replace(/<w:sym\b[^<>]*>/g, (tag) => {
    // One tag at a time: a `<` cannot sit inside a tag, so an opening that never closes ends at the next `<` and the scan stays linear.
    if (!tag.endsWith('/>')) return tag
    const font = /\bw:font="Wingdings\d?"/.exec(tag)
    if (font === null) return tag
    const hex = /\bw:char="([0-9A-Fa-f]{4})"/.exec(tag.slice(font.index + font[0].length))
    if (hex === null) return tag
    const mark = WINGDINGS_MARKS[parseInt(hex[1] as string, 16) & 0xff]
    return mark === undefined ? tag : `<w:t>${mark}</w:t>`
  })
}

/** Each `fldChar` that opens straight into an `ffData` whose first box closes before the `ffData` does, and whose `ffData` is followed by the `fldChar` end, becomes one glyph run. One pass: the open tags are found first, then each `ffData` body is bounded by the next `</w:ffData>` and searched inside, with every needle's next position remembered so no opening rescans text an earlier one scanned. */
function inlineCheckBoxFields(xml: string, isOn: (v: string | undefined) => boolean): string {
  const opens = /<w:fldChar\b[^<>]*>\s*<w:ffData>/g
  const tail = /\s*<\/w:fldChar>/y
  const nextFfEnd = nextOccurrence(xml, '</w:ffData>')
  const nextBox = nextOccurrence(xml, '<w:checkBox>')
  const nextBoxEnd = nextOccurrence(xml, '</w:checkBox>')
  const out: string[] = []
  let copied = 0
  // The last `</w:ffData>` judged and where the fldChar end after it stops (-1: none), so openings that share an end do not walk the text after it again.
  let judgedEnd = -1
  let judgedTail = -1
  for (let open = opens.exec(xml); open !== null; open = opens.exec(xml)) {
    const bodyStart = open.index + open[0].length
    const bodyEnd = nextFfEnd(bodyStart)
    if (bodyEnd === -1) break
    const boxStart = nextBox(bodyStart)
    if (boxStart === -1 || boxStart >= bodyEnd) continue
    const innerStart = boxStart + '<w:checkBox>'.length
    const innerEnd = nextBoxEnd(innerStart)
    if (innerEnd === -1 || innerEnd >= bodyEnd) continue
    if (bodyEnd !== judgedEnd) {
      judgedEnd = bodyEnd
      tail.lastIndex = bodyEnd + '</w:ffData>'.length
      judgedTail = tail.exec(xml) === null ? -1 : tail.lastIndex
    }
    if (judgedTail === -1) continue
    const box = xml.slice(innerStart, innerEnd)
    const checked = /<w:checked(?:\s+w:val="([^"]*)")?\s*\/>/.exec(box)
    const dflt = /<w:default(?:\s+w:val="([^"]*)")?\s*\/>/.exec(box)
    const on = checked !== null ? isOn(checked[1]) : dflt !== null && isOn(dflt[1])
    out.push(xml.slice(copied, open.index), `<w:t>${on ? '\u2611' : '\u2610'}</w:t>`)
    copied = judgedTail
    opens.lastIndex = copied
  }
  if (copied === 0) return xml
  out.push(xml.slice(copied))
  return out.join('')
}

/** The first index of `needle` at or after `from`, for callers whose `from` never decreases: a hit still ahead of `from` is the answer again, and a miss stays a miss, so the text is walked once per needle however many openings ask. */
function nextOccurrence(xml: string, needle: string): (from: number) => number {
  let at = -2
  return (from) => {
    if (at === -1 || at >= from) return at
    at = xml.indexOf(needle, from)
    return at
  }
}

/** What a .docx holds that docxText does not print: charts and SmartArt by count, and the header, footer, footnote, endnote and comment parts that carry text. Empty when there is none, so a plain document gets no closing line. */
function leftOutParts(entries: Record<string, Uint8Array>, budget: OoxmlPartBudget): string[] {
  const keys = Object.keys(entries)
  const names = keys.map((n) => n.toLowerCase())
  const holdsText = (pattern: RegExp): boolean =>
    keys.some((key) => {
      if (!pattern.test(key.toLowerCase())) return false
      const xml = decodeZipEntry(entries, key, budget)
      return xml !== null && /<w:t(?:\s[^>]*)?>\s*[^<\s]/.test(xml)
    })
  const out: string[] = []
  const charts = names.filter((n) => /^word\/charts\/chart\d*\.xml$/.test(n)).length
  if (charts > 0) out.push(charts === 1 ? '1 chart' : `${charts} charts`)
  if (names.some((n) => /^word\/diagrams\/data\d*\.xml$/.test(n))) out.push('SmartArt')
  if (holdsText(/^word\/header\d*\.xml$/)) out.push('headers')
  if (holdsText(/^word\/footer\d*\.xml$/)) out.push('footers')
  if (holdsText(/^word\/footnotes\.xml$/)) out.push('footnotes')
  if (holdsText(/^word\/endnotes\.xml$/)) out.push('endnotes')
  if (holdsText(/^word\/comments\.xml$/)) out.push('comments')
  return out
}

interface DocxBody {
  parsed: unknown
  /** Parts of the file that hold content the text output leaves out (charts, SmartArt, headers, footers, footnotes, endnotes, comments). */
  leftOut: () => string[]
  /** Heading level of a paragraph style id (null: not a heading), through the document's own styles when it has them. */
  headingLevel: (styleVal: string | undefined) => number | null
}

/** The package's main part: the target of the officeDocument relationship in `_rels/.rels` (ECMA-376 Part 2, 9.1.1) when that part exists, else today's `word/document.xml`. Some producers name it `word/document2.xml` or `word/main.xml`. A `.rels` that does not parse is no reason to refuse a document that has the usual part. */
async function mainPartName(entries: Record<string, Uint8Array>, budget: OoxmlPartBudget): Promise<string> {
  const usual = 'word/document.xml'
  const relsXml = decodeZipEntry(entries, '_rels/.rels', budget)
  if (relsXml === null) return usual
  let root: unknown
  try {
    root = await parseOoxmlPart(relsXml)
  } catch {
    return usual
  }
  const relationships = (root as Record<string, unknown> | null)?.['Relationships']
  const list = (relationships as Record<string, unknown> | null | undefined)?.['Relationship']
  for (const rel of Array.isArray(list) ? list : list === undefined ? [] : [list]) {
    const node = rel as Record<string, unknown> | null
    const type = node?.['@_Type']
    const target = node?.['@_Target']
    if (typeof type !== 'string' || typeof target !== 'string' || !type.endsWith('/officeDocument')) continue
    const part = target.replace(/^\//, '').replace(/^\.\//, '')
    if (entries[part] !== undefined) return part
  }
  return usual
}

/** Elements that wrap runs or paragraphs without changing the order they read in: a link, a tracked insertion or move target, a smart tag, a field, a content control, a text-direction or custom-XML wrapper (ECMA-376 Part 1, 17.16.22, 17.13.5.18, 17.13.5.28, 17.5.2). Flattened before the parse so their runs stay beside the runs around them. */
const RUN_WRAPPERS: ReadonlySet<string> = new Set(['w:hyperlink', 'w:ins', 'w:moveTo', 'w:smartTag', 'w:customXml', 'w:fldSimple', 'w:sdt', 'w:sdtContent', 'w:dir', 'w:bdo'])
/** Table elements, flattened as well when only the text or the headings are wanted, so a table's paragraphs read where the table sits instead of after every paragraph beside it. `docxTables` keeps them. */
const TABLE_WRAPPERS: ReadonlySet<string> = new Set(['w:tbl', 'w:tr', 'w:tc'])
/** The source of a tracked move: the same words show again at the move target, so they are read once, there. */
const MOVED_AWAY: ReadonlySet<string> = new Set(['w:moveFrom'])

async function loadDocumentBody(filePath: string, keepTables = false): Promise<DocxBody> {
  const entries = await readOoxmlZip(filePath, '.docx')
  const budget = ooxmlPartBudget()
  const mainPart = await mainPartName(entries, budget)
  const xml = decodeZipEntry(entries, mainPart, budget)
  if (xml === null) throw new NotAnOfficeDocumentError(`no word/document.xml found in ${filePath} (not a valid .docx?)`)
  const flat = rewriteTags(xml, { drop: keepTables ? RUN_WRAPPERS : new Set([...RUN_WRAPPERS, ...TABLE_WRAPPERS]), dropWithBody: MOVED_AWAY })
  const parsed = await parseOoxmlPart(inlineMathRuns(inlineCheckMarks(inlineRunSeparators(flat)),'<w:r><w:t xml:space="preserve">', '</w:t></w:r>'))
  dropAlternateContentFallbacks(parsed)
  const stylesXml = decodeZipEntry(entries, 'word/styles.xml', budget)
  const levels = stylesXml !== null ? headingLevelsByStyleId(await parseOoxmlPart(stylesXml)) : new Map<string, number | null>()
  const headingLevel = (styleVal: string | undefined): number | null => {
    if (styleVal === undefined) return null
    return levels.has(styleVal) ? (levels.get(styleVal) ?? null) : headingLevelOfId(styleVal)
  }
  return { parsed, headingLevel, leftOut: () => leftOutParts(entries, budget) }
}

export async function docxOutline(filePath: string): Promise<DocxHeading[]> {
  const { parsed, headingLevel } = await loadDocumentBody(filePath)
  const paragraphs = collectElements(parsed, 'w:p')
  const out: DocxHeading[] = []
  for (const p of paragraphs) {
    const level = headingLevel(paragraphStyleVal(p))
    if (level === null) continue
    const text = collectTextRuns(p, 'w:t').join('').trim()
    if (text.length > 0) out.push({ level, text })
  }
  return out
}

/** `markdownHeadings` prefixes each Heading N / Title paragraph with N `#`s (the same levels docxOutline reports) so a `--section` filter can find it; the embedding extractor leaves it off and keeps the plain lines. */
export async function docxText(filePath: string, opts: { markdownHeadings?: boolean; noteLeftOut?: boolean } = {}): Promise<string> {
  const { parsed, headingLevel, leftOut } = await loadDocumentBody(filePath)
  const paragraphs = collectElements(parsed, 'w:p')
  const lines = paragraphs
    .map((p) => {
      const text = collectTextRuns(p, 'w:t').join('')
      const level = opts.markdownHeadings === true ? headingLevel(paragraphStyleVal(p)) : null
      return level !== null && text.trim().length > 0 ? `${'#'.repeat(level)} ${text.trim()}` : text
    })
    .filter((t) => t.trim().length > 0)
  // The closing line is for a person or model reading the output; the embedding extractor leaves `noteLeftOut` off so it never enters the search index.
  const missing = opts.noteLeftOut === true ? leftOut() : []
  if (missing.length > 0) lines.push(`[Left out of this text: ${missing.join(', ')}]`)
  return lines.join('\n\n')
}

export async function docxTables(filePath: string): Promise<DocxTable[]> {
  const { parsed } = await loadDocumentBody(filePath, true)
  // A table nested in a cell is a table in its own right: without includeNested it is never reported, and its rows are only visible as the text they leak into the parent cell.
  const tbls = collectElements(parsed, 'w:tbl', { includeNested: true })
  const out: DocxTable[] = []

  for (let i = 0; i < tbls.length; i++) {
    const tbl = tbls[i]
    const trElements = collectElements(tbl, 'w:tr')
    const rows: string[][] = []
    let maxCols = 0

    for (const tr of trElements) {
      const tcElements = collectElements(tr, 'w:tc')
      const rowCells: string[] = []
      for (const tc of tcElements) {
        // A merged cell (w:gridSpan, ECMA-376 17.4.17) covers n grid columns but is one w:tc, so without padding every later cell lands n-1 columns too far left. The text sits in the first column it covers and the rest are blank (not repeated, so a value is never counted twice). A w:vMerge continuation cell is a real, empty w:tc in each row it spans, so it already keeps its column.
        const span = gridSpanOf(tc)
        // Paragraph-aware, and blind to a nested table: the nested rows are reported as their own table instead of being flattened into this cell. A line break is already a `\n` run by the time the tree is parsed (see inlineRunSeparators), and a markdown cell cannot hold a newline, so it becomes a space here.
        const cellText = collectParagraphTexts(tc, 'w:p', 'w:t', ['w:tbl'])
          .map((t) => t.replace(/\r?\n/g, ' ').trim())
          .filter((t) => t.length > 0)
          .join(' ')
        rowCells.push(cellText)
        for (let k = 1; k < span; k++) rowCells.push('')
      }
      if (rowCells.length > maxCols) maxCols = rowCells.length
      rows.push(rowCells)
    }

    if (rows.length > 0) {
      out.push({
        tableIndex: i + 1,
        rowCount: rows.length,
        colCount: maxCols,
        rows,
      })
    }
  }

  return out
}

export function formatDocxTables(tables: DocxTable[], opts?: { tableIndex?: number | undefined }): string {
  if (tables.length === 0) return 'no tables found in document'

  const selected = opts?.tableIndex !== undefined
    ? tables.filter((t) => t.tableIndex === opts.tableIndex)
    : tables

  if (selected.length === 0) {
    return `table ${opts?.tableIndex} not found (document has ${tables.length} table${tables.length === 1 ? '' : 's'})`
  }

  const sections: string[] = []

  for (const table of selected) {
    const lines: string[] = [
      `Table ${table.tableIndex} (${table.rowCount} row${table.rowCount === 1 ? '' : 's'} x ${table.colCount} col${table.colCount === 1 ? '' : 's'}):`,
    ]
    if (table.rows.length === 0) {
      lines.push('  (empty)')
      sections.push(lines.join('\n'))
      continue
    }

    const header = table.rows[0]!
    const padCols = Math.max(table.colCount, 1)
    const paddedHeader = [...header]
    while (paddedHeader.length < padCols) paddedHeader.push('')
    lines.push('| ' + paddedHeader.map((c) => displaySafeText(c.replace(/\|/g, '\\|'))).join(' | ') + ' |')
    lines.push('| ' + Array.from({ length: padCols }, () => '---').join(' | ') + ' |')

    for (let r = 1; r < table.rows.length; r++) {
      const row = table.rows[r]!
      const paddedRow = [...row]
      while (paddedRow.length < padCols) paddedRow.push('')
      lines.push('| ' + paddedRow.map((c) => displaySafeText(c.replace(/\|/g, '\\|'))).join(' | ') + ' |')
    }

    sections.push(lines.join('\n'))
  }

  return sections.join('\n\n')
}
