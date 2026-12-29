/** HTML extractor — headings, id/class attributes, link/script imports. Symbols: `html_id`    — id="..." attribute values (noise-filtered) `html_class` — individual class tokens from class="..." (noise-filtered) Imports: `html_link`   — href values from <link> tags `html_script` — src values from <script> tags Sections: <h1>–<h6> headings with computed end-lines. */

import type { SymbolEntry } from '../parser_types.js'
import type { MiniSection, AdapterImport } from './common.js'
import { buildLineIndex, offsetToLine, assignFlatEndLines, maskHtmlNoise, findHtmlHeadingMatches } from './common.js'
import { countContentLines } from '../util.js'
import { findElements } from './markup_scan.js'
import { extractTopLevelDeclarations } from './sfc_idx.js'

const INLINE_SCRIPT_OPEN_RE = /<script(?=[\s>])/gi
const INLINE_SCRIPT_CLOSE_RE = /<\/script\s*>/gi
const SCRIPT_SRC_ATTR_RE = /(?<![\w-])src\s*=/i
const SCRIPT_TYPE_ATTR_RE = /(?<![\w-])type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i
// The values the HTML Standard gives a classic or module script; anything else (JSON, an import map, a template) is data.
const JAVASCRIPT_SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript'])

/** True when the open-tag attributes of a script element make it inline code of the page: no `src`, and a type that is absent or one of the JavaScript types. An unrecognised type is data, so it is skipped. */
function isInlineJavaScript(attrs: string): boolean {
  if (SCRIPT_SRC_ATTR_RE.test(attrs)) return false
  const m = SCRIPT_TYPE_ATTR_RE.exec(attrs)
  if (m === null) return true
  return JAVASCRIPT_SCRIPT_TYPES.has((m[1] ?? m[2] ?? m[3] ?? '').trim().toLowerCase())
}

function htmlTagEnd(text: string, start: number): number {
  let quote = ''
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (quote !== '') {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return i + 1
    }
  }
  return -1
}

function htmlTagAt(text: string, start: number): { name: string; end: number; closing: boolean } | null {
  if (text[start] !== '<') return null
  let nameStart = start + 1
  const closing = text[nameStart] === '/'
  if (closing) nameStart++
  if (!/[a-z]/i.test(text[nameStart] ?? '')) return null
  while (nameStart < text.length && !/[ \t\n\r\f/>]/.test(text[nameStart]!)) nameStart++
  return {
    name: text.slice(start + (closing ? 2 : 1), nameStart).toLowerCase(),
    end: htmlTagEnd(text, nameStart),
    closing,
  }
}

function findRawHtmlClose(text: string, start: number, name: string): { start: number; end: number } | null {
  let cursor = start
  while (cursor < text.length) {
    const candidate = text.indexOf('<', cursor)
    if (candidate < 0) return null
    if (
      text[candidate + 1] === '/' &&
      text.slice(candidate + 2, candidate + name.length + 2).toLowerCase() === name &&
      /[ \t\n\r\f/>]/.test(text[candidate + name.length + 2] ?? ' ')
    ) {
      const end = htmlTagEnd(text, candidate + name.length + 2)
      return end < 0 ? null : { start: candidate, end }
    }
    cursor = candidate + 1
  }
  return null
}

function skipHtmlDelimited(text: string, start: number, close: string): number {
  const end = text.indexOf(close, start)
  return end < 0 ? text.length : end + close.length
}

const LIQUID_COMMENT_OPEN_RE = /\{%-?\s*comment\s*-?%\}/iy
const LIQUID_COMMENT_CLOSE_RE = /\{%-?\s*endcomment\s*-?%\}/iy

function skipLiquidComment(text: string, start: number): number {
  LIQUID_COMMENT_OPEN_RE.lastIndex = start
  const open = LIQUID_COMMENT_OPEN_RE.exec(text)
  if (open?.index !== start) return start
  let cursor = LIQUID_COMMENT_OPEN_RE.lastIndex
  while (cursor < text.length) {
    const candidate = text.indexOf('{%', cursor)
    if (candidate < 0) return text.length
    LIQUID_COMMENT_CLOSE_RE.lastIndex = candidate
    const close = LIQUID_COMMENT_CLOSE_RE.exec(text)
    if (close?.index === candidate) return LIQUID_COMMENT_CLOSE_RE.lastIndex
    cursor = candidate + 2
  }
  return text.length
}

/** Blank CSS bodies while preserving tags, newlines, and source offsets. */
export function maskHtmlStyleBodies(text: string): string {
  const ranges: Array<{ start: number; end: number }> = []
  let cursor = 0
  let svgDepth = 0
  while (cursor < text.length) {
    if (text.startsWith('<!--', cursor)) {
      cursor = skipHtmlDelimited(text, cursor + 4, '-->')
      continue
    }
    if (text.startsWith('<![CDATA[', cursor)) {
      cursor = skipHtmlDelimited(text, cursor + 9, ']]>')
      continue
    }
    if (text.startsWith('{%', cursor)) {
      const end = skipLiquidComment(text, cursor)
      if (end !== cursor) {
        cursor = end
        continue
      }
    }
    if (text.startsWith('<!', cursor) || text.startsWith('<?', cursor)) {
      const end = htmlTagEnd(text, cursor + 2)
      if (end < 0) break
      cursor = end
      continue
    }
    const tag = htmlTagAt(text, cursor)
    if (tag === null) {
      cursor++
      continue
    }
    if (tag.end < 0) break
    if (tag.closing) {
      if (tag.name === 'svg') svgDepth = Math.max(0, svgDepth - 1)
      cursor = tag.end
      continue
    }
    const selfClosing = /\/\s*>$/.test(text.slice(cursor, tag.end))
    if (tag.name === 'svg') {
      if (!selfClosing) svgDepth++
      cursor = tag.end
      continue
    }
    if (tag.name === 'plaintext') break
    if (tag.name === 'style' && svgDepth > 0 && selfClosing) {
      cursor = tag.end
      continue
    }
    if (tag.name === 'script' || tag.name === 'style' || tag.name === 'title' || tag.name === 'textarea') {
      const close = findRawHtmlClose(text, tag.end, tag.name)
      if (tag.name === 'style') ranges.push({ start: tag.end, end: close?.start ?? text.length })
      if (close === null) break
      cursor = close.end
      continue
    }
    cursor = tag.end
  }

  if (ranges.length === 0) return text
  const chunks: string[] = []
  let copiedThrough = 0
  for (const range of ranges) {
    chunks.push(text.slice(copiedThrough, range.start), text.slice(range.start, range.end).replace(/[^\n]/g, ' '))
    copiedThrough = range.end
  }
  chunks.push(text.slice(copiedThrough))
  return chunks.join('')
}

export interface HtmlSection {
  readonly heading: string
  readonly level: number
  readonly line: number
  readonly endLine: number
}

// id and class attributes. The negative lookbehind requires a proper left boundary (not preceded by a word char or hyphen) so this only matches a bare `id=`/`class=` attribute, not the tail of a longer attribute name like `data-id=`, `data-testid=`, `data-class=`, etc. The closing quote must match the SAME character that opened it (captured in group 1) -- a static ["'] charclass on both ends lets a literal apostrophe inside a double-quoted value (or vice versa) prematurely truncate the match, since [^"']+ excludes both quote characters unconditionally regardless of which one is actually delimiting this value. A per-character negative lookahead against the captured opener (rather than a static exclusion charclass) is required so the body can legally contain the non-delimiting quote. [\s\S] (not a bare `.`) so an attribute value spanning a literal newline -- valid HTML, produced by some auto-formatters wrapping long id/class/href/src lists -- still matches instead of silently dropping the symbol/ref. Mirrors liquid.ts's INCLUDE_RE/SECTION_RE/RENDER_RE, which already use this idiom for the same quoted-value-capture shape.
const ID_RE = /(?<![\w-])id=(["'])((?:(?!\1)[\s\S])+)\1/gi
const CLASS_RE = /(?<![\w-])class=(["'])((?:(?!\1)[\s\S])+)\1/gi

// Link and script imports
const LINK_RE = /<link[^>]*href=(["'])((?:(?!\1)[\s\S])+)\1/gi
const SCRIPT_RE = /<script[^>]*src=(["'])((?:(?!\1)[\s\S])+)\1/gi

// Common/noisy ids and classes to suppress
const NOISE_IDS_CLASSES = new Set([
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'container', 'wrapper', 'row', 'col', 'main', 'content',
  'header', 'footer', 'nav', 'navbar', 'menu', 'button', 'link', 'text',
  'box', 'section', 'page',
])

function isNoise(name: string): boolean {
  return NOISE_IDS_CLASSES.has(name.toLowerCase())
}

// Cap on total html_id/html_class symbols emitted, consistent with the MAX_SYMBOLS convention used by the other language adapters (e.g. powershell_idx.ts, ini_idx.ts) - minified or framework-generated HTML can otherwise emit thousands of duplicate symbol rows.
const MAX_SYMBOLS = 10_000 // raised from 500: see makeSymbolEmitter's own comment in common.ts for the measurement

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

// Matches one open/close/self-closing tag, consuming quoted attribute values as a unit so an embedded `>` inside an attribute (`title="a > b"`) can't end the match early. The attribute section is gated behind a mandatory leading `\s`, so it can never overlap with the preceding tag-name quantifier -- self-closing is read off the raw match text afterward rather than a trailing `(\/?)` capture, which would otherwise be ambiguous with the same attribute section swallowing that `/` first. It is no longer run as a regex: a start whose attribute section never reaches its `>` (an unpaired quote, or the end of the text) read on to the end of the file and then the engine tried the next `<`, so n such starts cost n squared. {@link makeTagScanner} walks the same grammar by hand and remembers where a failed walk was outside a quote.
export interface HtmlTag {
  readonly start: number
  readonly end: number
  readonly isClose: boolean
  readonly name: string
  readonly selfClosing: boolean
}

/** A scanner over `code` that returns the next tag at or after `from` under the grammar `<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?:\s(?:"[^"]*"|'[^']*'|[^'">])*)?>`, or null when none remains; call it again with the previous tag's `end` for the one after. The attribute section is deterministic: outside a quote it runs to the first `>`, and a quote must be paired with the next like quote, else the start fails. Two starts whose walks are outside a quote at the same offset therefore end alike, so when a walk fails, every offset it was outside a quote at is recorded as dead and a later walk that reaches one of them fails at once. A later start inside one of the failed walk's quoted stretches is not cut, because its own walk begins outside a quote and can still succeed. */
export function makeTagScanner(code: string): (from: number) => HtmlTag | null {
  const head = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/g
  const stop = /[>"']/g
  let dead: Uint8Array | null = null
  return (from) => {
    head.lastIndex = from
    let m: RegExpExecArray | null
    while ((m = head.exec(code)) !== null) {
      const nameEnd = m.index + m[0].length
      let end = -1
      if (code[nameEnd] === '>') {
        end = nameEnd + 1
      } else if (nameEnd < code.length && /\s/.test(code[nameEnd] as string)) {
        let i = nameEnd + 1
        const outside: number[] = []
        for (;;) {
          if (dead !== null && dead[i] === 1) break
          stop.lastIndex = i
          const h = stop.exec(code)
          if (h === null) {
            outside.push(i, code.length + 1)
            break
          }
          if (h[0] === '>') {
            end = h.index + 1
            break
          }
          outside.push(i, h.index + 1)
          const closeQuote = code.indexOf(h[0], h.index + 1)
          if (closeQuote < 0) break
          i = closeQuote + 1
        }
        if (end < 0 && outside.length > 0) {
          dead ??= new Uint8Array(code.length + 2)
          for (let k = 0; k < outside.length; k += 2) dead.fill(1, outside[k], outside[k + 1])
        }
      }
      if (end >= 0) {
        return { start: m.index, end, isClose: m[1] === '/', name: (m[2] ?? '').toLowerCase(), selfClosing: code[end - 2] === '/' }
      }
      head.lastIndex = m.index + 1
    }
    return null
  }
}

// Total bytes of `code` a single extractHtml call will spend computing element spans, bounding the cost on a pathological file (deeply malformed or enormous markup) the same way MAX_SYMBOLS bounds the id/class loops below.
const ELEMENT_SPAN_SCAN_CAP = 2_000_000

/** One forward pass over `code` giving, for every non-void element whose close tag was found, the offset from its opening `<tag` to the end of its matching `</tag>`, keyed by the opening tag's own start offset. An id/class match sitting inside an opening tag looks up that tag's start in {@link openTagRanges} to find which element owns it, then in this map for the element's real end; a void element, a self-closing tag, or one whose close tag is never found (or the scan cap is hit first) is simply absent, so its id/class falls back to today's one-line span. `<style>` bodies are skipped whole rather than walked, since raw CSS is not masked by {@link maskHtmlNoise} and could otherwise contain `<`/`>` text that desyncs the tag balance. */
function buildElementSpans(code: string): { spans: Map<number, number>; openTagRanges: { start: number; end: number }[] } {
  const spans = new Map<number, number>()
  const openTagRanges: { start: number; end: number }[] = []
  const stack: { name: string; start: number }[] = []
  const nextTag = makeTagScanner(code)
  const styleClose = /<\/style\s*>/gi
  let styleCloseMissing = false
  let from = 0
  let m: HtmlTag | null
  while ((m = nextTag(from)) !== null) {
    if (m.start > ELEMENT_SPAN_SCAN_CAP) break
    const { isClose, name, selfClosing } = m
    const tagEnd = m.end
    from = tagEnd
    if (isClose) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.name === name) {
          spans.set(stack[i]!.start, tagEnd)
          stack.length = i
          break
        }
      }
      continue
    }
    openTagRanges.push({ start: m.start, end: tagEnd })
    if (selfClosing || VOID_ELEMENTS.has(name)) continue
    if (name === 'style') {
      // One miss settles every later `<style`: a close tag is searched for from a later offset, so none is found either. Copying `code.slice(tagEnd)` per style tag was a second quadratic.
      if (styleCloseMissing) continue
      styleClose.lastIndex = tagEnd
      const closeMatch = styleClose.exec(code)
      if (closeMatch === null) styleCloseMissing = true
      else from = closeMatch.index + closeMatch[0].length
      continue
    }
    stack.push({ name, start: m.start })
  }
  return { spans, openTagRanges }
}

// Binary search for the open tag whose own `<name attrs>` text contains `offset` (where an id/class attribute match always lands), so its start can key into `spans`. Tag ranges are non-overlapping and strictly increasing, since one tag's own attribute text cannot legally contain another tag's `<`.
function findEnclosingTagStart(openTagRanges: readonly { start: number; end: number }[], offset: number): number | null {
  let lo = 0
  let hi = openTagRanges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const range = openTagRanges[mid]!
    if (offset < range.start) hi = mid - 1
    else if (offset >= range.end) lo = mid + 1
    else return range.start
  }
  return null
}

export function extractHtml(
  content: string,
  filePath: string,
): { symbols: SymbolEntry[]; imports: AdapterImport[]; sections: HtmlSection[] } {
  const symbols: SymbolEntry[] = []
  const imports: AdapterImport[] = []
  const sections: MiniSection[] = []
  // Blank out comments, <script>/<style> bodies, and CDATA sections before extraction so embedded code cannot produce HTML symbols or sections.
  const code = maskHtmlNoise(maskHtmlStyleBodies(content))
  const lineIndex = buildLineIndex(code)

  // Headings → sections
  for (const hm of findHtmlHeadingMatches(code)) {
    if (hm.heading) {
      const line = offsetToLine(lineIndex, hm.offset)
      sections.push({ heading: hm.heading, level: hm.level, line, endLine: line })
    }
    // Check for id anchor inside the tag. [\s\S] (not a bare `.`) for the same reason as ID_RE above -- hm.tag's opening-tag segment can span a literal newline (HTML_HEADING_RE's `[^>]*` attributes match already permits it), so an id value wrapped across lines must still match instead of silently dropping the heading's anchor-id section.
    const idM = /(?<![\w-])id=(["'])((?:(?!\1)[\s\S])+)\1/i.exec(hm.tag)
    if (idM) {
      const anchorId = idM[2] ?? ''
      if (anchorId && !isNoise(anchorId)) {
        const line = offsetToLine(lineIndex, hm.offset)
        sections.push({ heading: anchorId, level: hm.level, line, endLine: line })
      }
    }
  }

  // Sort and assign end-lines
  sections.sort((a, b) => a.line - b.line)
  const totalLines = countContentLines(code)
  assignFlatEndLines(sections, totalLines)

  // id and class attributes. Deduped by (kind, name, line) - first occurrence wins within its own kind, mirroring makeSymbolEmitter's `${name}\0${line}` key semantics in common.ts - and capped at MAX_SYMBOLS total, consistent with the other language adapters. `kind` must be part of the key: html_id and html_class are distinct namespaces, and an element commonly repeats the same token as both (`id="pricing" class="pricing"`); a shared set keyed only on (name, line) let the id loop, which runs first, silently swallow the class as a false duplicate.
  const seenId = new Set<string>()
  const seenClass = new Set<string>()

  // id attributes. Spans the whole element (open tag through its matching close tag), found by buildElementSpans's tag-balance scan, so `read`/`section "file.html::someId"` returns the element instead of just the line its opening tag's id sits on; a void element, a self-closing tag, or one with no discoverable close tag keeps today's one-line span.
  const { spans: elementSpans, openTagRanges } = buildElementSpans(code)
  for (const m of code.matchAll(ID_RE)) {
    if (symbols.length >= MAX_SYMBOLS) break
    const idVal = m[2] ?? ''
    if (idVal && !isNoise(idVal)) {
      const line = offsetToLine(lineIndex, m.index ?? 0)
      const key = `${idVal}\0${line}`
      if (!seenId.has(key)) {
        seenId.add(key)
        const tagStart = findEnclosingTagStart(openTagRanges, m.index ?? 0)
        const elementEnd = tagStart !== null ? elementSpans.get(tagStart) : undefined
        const lineEnd = elementEnd !== undefined ? offsetToLine(lineIndex, elementEnd - 1) : line
        symbols.push({ filePath, name: idVal, kind: 'html_id', lineStart: line, lineEnd, body: '', docstring: '', parent: '' })
      }
    }
  }

  // class attributes
  for (const m of code.matchAll(CLASS_RE)) {
    if (symbols.length >= MAX_SYMBOLS) break
    const classVal = m[2] ?? ''
    if (classVal) {
      const line = offsetToLine(lineIndex, m.index ?? 0)
      for (const cls of classVal.split(/\s+/)) {
        if (symbols.length >= MAX_SYMBOLS) break
        if (cls && !isNoise(cls)) {
          const key = `${cls}\0${line}`
          if (!seenClass.has(key)) {
            seenClass.add(key)
            symbols.push({ filePath, name: cls, kind: 'html_class', lineStart: line, lineEnd: line, body: '', docstring: '', parent: '' })
          }
        }
      }
    }
  }

  // link href
  for (const m of code.matchAll(LINK_RE)) {
    const href = m[2] ?? ''
    if (href) {
      const line = offsetToLine(lineIndex, m.index ?? 0)
      imports.push({ kind: 'html_link', target: href, line })
    }
  }

  // script src
  for (const m of code.matchAll(SCRIPT_RE)) {
    const src = m[2] ?? ''
    if (src) {
      const line = offsetToLine(lineIndex, m.index ?? 0)
      imports.push({ kind: 'html_script', target: src, line })
    }
  }

  // Functions of inline scripts. `code` keeps each script tag and blanks its body (and any comment around it), so the elements come from `code` and the body text from `content` at the same offsets.
  for (const el of findElements(code, INLINE_SCRIPT_OPEN_RE, INLINE_SCRIPT_CLOSE_RE)) {
    if (symbols.length >= MAX_SYMBOLS) break
    if (!isInlineJavaScript(el.attrs)) continue
    const bodyStart = el.bodyEnd - el.body.length
    const found = extractTopLevelDeclarations(content.slice(bodyStart, el.bodyEnd), filePath, offsetToLine(lineIndex, bodyStart))
    for (const sym of found) {
      if (symbols.length >= MAX_SYMBOLS) break
      symbols.push(sym)
    }
  }

  const finalSections: HtmlSection[] = sections.map((s) => ({
    heading: s.heading,
    level: s.level,
    line: s.line,
    endLine: s.endLine,
  }))

  return { symbols, imports, sections: finalSections }
}
