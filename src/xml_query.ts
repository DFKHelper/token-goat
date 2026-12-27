/** XML structure inspection and querying for token-goat. Provides lightweight, generic, security-safe XML parsing without external entity resolution (XXE safe) for structural outlining (`xml-outline`) and tag/path querying (`xml-query`). Deliberately generic and schema-agnostic: makes no assumptions about specific XML vocabularies, namespaces, or domain models. */

import { displaySafeText } from './paths.js'
import { countNoun, pushAll } from './util.js'
import { evalPredicate, getAttrValue, matchTag, parseXmlPath } from './xml_selector.js'

export interface XmlNode {
  tag: string
  attributes: Record<string, string>
  children: XmlNode[]
  text: string
  /** Text and child elements in document order, set only when text follows a child element (mixed content). */
  mixed?: Array<string | XmlNode>
  line: number
  lineEnd: number
}

// Adds text to a node and, once the node has a child element, keeps document order so a serializer can print `One<b>bold</b>Two` as written instead of `OneTwo` then `<b>`.
function appendNodeText(node: XmlNode, chunk: string): void {
  if (node.children.length > 0 && node.mixed === undefined) {
    node.mixed = node.text ? [node.text, ...node.children] : [...node.children]
  }
  node.text += chunk
  if (node.mixed !== undefined) {
    const last = node.mixed[node.mixed.length - 1]
    if (typeof last === 'string') node.mixed[node.mixed.length - 1] = last + chunk
    else node.mixed.push(chunk)
  }
}

export interface XmlOutlineSummary {
  rootTag: string
  namespaces: Record<string, string>
  doctype: string | null
  totalElements: number
  uniqueTags: string[]
  maxDepth: number
  tree: XmlOutlineElement
}

export interface XmlOutlineElement {
  tag: string
  attributes: Record<string, string>
  childCount: number
  children: XmlOutlineElement[]
  textLength: number
}

// XML Names are Unicode, not ASCII: `<café>` and `<数据>` are as legal as `<item>`, and an ASCII-only class truncated the first at its first non-ASCII character and dropped the second from the tree entirely. These follow the NameStartChar/NameChar productions of XML 1.0; the surrogate range is included so a name from an astral plane matches as its two code units.
const XML_NAME_START = 'A-Za-z_:\u00C0-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uD800-\uDFFF\uF900-\uFDCF\uFDF0-\uFFFD'
const XML_NAME_REST = 'A-Za-z_:\u00C0-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uD800-\uDFFF\uF900-\uFDCF\uFDF0-\uFFFD0-9.\u00B7\u0300-\u036F\u203F-\u2040-'
const XML_NAME = `[${XML_NAME_START}][${XML_NAME_REST}]*`

// The region between a tag name and its closing `>`. A `>` is legal inside a quoted attribute value -- only `<` and `&` are forbidden there -- so a scan that stops at the first `>` ends the start tag in the middle of a value. Quoted spans are consumed whole; the bare-quote alternative is last so an unpaired quote in a malformed document still parses rather than dropping the element silently. An unpaired quote is consumed bare only when no closing quote of its kind follows, so at every position exactly one alternative applies. The earlier bare-quote alternative `["']` overlapped the paired ones, and a document of unclosed quotes (`<a b="` repeated, no `>`) made the engine try every way of pairing them, doubling the time with each quote. Inside {@link xmlTokenScanText} a `>` always follows a closing quote, so a pair is never a dead end and the bare alternative is reached only by a quote that has no partner: the match is the one the overlapping form settled on.
export const XML_ATTR_REGION = `(?:[^>"']|"[^"]*"|'[^']*'|"(?![^"]*")|'(?![^']*'))*?`

/** The part of `text` a markup token can occupy: every token ends in `>`, so what follows the last one is never matched, and cutting it off spares each failed token start from scanning to the end of an unterminated document. */
export function xmlTokenScanText(text: string): string {
  return text.slice(0, text.lastIndexOf('>') + 1)
}

// Same rule for a doctype: a SystemLiteral is quoted and may contain `>`, and stopping at the first one let a document hide an element inside one and have it read as the root.
const XML_DOCTYPE_TOKEN = `<!DOCTYPE(?:[^>"']|"[^"]*"|'[^']*')*>`

/** The source of the one pattern that tokenizes a document into tags, comments, CDATA sections, processing instructions and a doctype. The five alternatives begin with different characters after the `<`, so at any `<` at most one of them applies. The rule below guards against a class that can match half a grapheme, which is exactly what an XML name class must do: the NameChar production lists the combining marks U+0300-U+036F and the zero-width joiner U+200D as name characters in their own right, and an astral name matches as its two code units. Matching per code unit is the intent, not an oversight. */
export function xmlTokenSource(): string {
  return (
    `<(\\/)?(${XML_NAME})(${XML_ATTR_REGION})(\\/)?>` +
    `|<!--[\\s\\S]*?-->` +
    `|<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>` +
    `|<\\?[\\s\\S]*?\\?>` +
    `|${XML_DOCTYPE_TOKEN}`
  )
}

/** Finds where a doctype that begins at a given point ends, in work linear in the text. The pattern it replaces for this one token (see XML_DOCTYPE_TOKEN) read to the end of the text from every `<!DOCTYPE` that never closed, so n unclosed openers cost n squared. The walk is the pattern's: from the body start, the next `>`, `"` or `'` ends it, or a quote jumps to its partner and the walk goes on from there. Two things keep the total linear. A table gives the next such character from any point in one step. And a walk that fails marks each quote it opened, because any later walk reaching one of them follows the same steps and fails the same way. */
class DoctypeScanner {
  private nextSpecial: Int32Array | null = null
  private readonly failedAt = new Set<number>()

  constructor(private readonly text: string) {}

  private table(): Int32Array {
    if (this.nextSpecial !== null) return this.nextSpecial
    const n = this.text.length
    const table = new Int32Array(n + 1)
    table[n] = -1
    for (let i = n - 1; i >= 0; i--) {
      const c = this.text.charCodeAt(i)
      table[i] = c === 62 || c === 34 || c === 39 ? i : table[i + 1]!
    }
    this.nextSpecial = table
    return table
  }

  /** The index of the `>` that ends the doctype whose body starts at `from`, or -1 when it never closes. */
  closeOf(from: number): number {
    const table = this.table()
    const opened: number[] = []
    let at = from
    for (;;) {
      const s = table[at]!
      if (s < 0 || this.failedAt.has(s)) break
      if (this.text.charCodeAt(s) === 62) return s
      const partner = this.text.indexOf(this.text[s]!, s + 1)
      if (partner < 0) {
        opened.push(s)
        break
      }
      opened.push(s)
      at = partner + 1
    }
    for (const s of opened) this.failedAt.add(s)
    return -1
  }
}

/** Every token of `scanText` in order, as the global pattern would find them, without its cost on a malformed document. A comment, CDATA section or processing instruction whose end never comes fails by reading to the end of the text, and the global pattern then tried every later start of the same kind and failed the same way: n unclosed starts cost n squared. A failed search is final (when nothing closes after one start, nothing closes after a later one), so the first miss of a kind rules out the rest of that kind. Tags and doctypes are not final in that way and are tried at every `<`. */
export function* xmlTokens(scanText: string): Generator<{ match: RegExpExecArray; end: number }> {
  const token = new RegExp(xmlTokenSource(), 'giy')
  const dead = { comment: false, cdata: false, pi: false }
  const doctype = new DoctypeScanner(scanText)
  let pos = 0
  for (;;) {
    const lt = scanText.indexOf('<', pos)
    if (lt < 0) return
    pos = lt + 1
    const next = scanText.charCodeAt(lt + 1)
    let kind: keyof typeof dead | null = null
    if (next === 33) {
      if (scanText.startsWith('--', lt + 2)) kind = 'comment'
      else if (scanText.slice(lt + 2, lt + 9).toLowerCase() === '[cdata[') kind = 'cdata'
      else if (scanText.slice(lt + 2, lt + 9).toLowerCase() === 'doctype') {
        const close = doctype.closeOf(lt + 9)
        if (close < 0) continue
        const match = Object.assign([scanText.slice(lt, close + 1), undefined, undefined, undefined, undefined, undefined], { index: lt, input: scanText }) as unknown as RegExpExecArray
        pos = close + 1
        yield { match, end: pos }
        continue
      }
    } else if (next === 63) kind = 'pi'
    if (kind !== null && dead[kind]) continue
    token.lastIndex = lt
    const match = token.exec(scanText)
    if (match === null) {
      if (kind !== null) dead[kind] = true
      continue
    }
    pos = token.lastIndex
    yield { match, end: token.lastIndex }
  }
}

/** Decodes standard XML entities and numeric character references. */
export function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:quot|apos|lt|gt|amp|#x([0-9a-fA-F]+)|#([0-9]+));/g, (match, hex, dec) => {
    if (match === '&quot;') return '"'
    if (match === '&apos;') return "'"
    if (match === '&lt;') return '<'
    if (match === '&gt;') return '>'
    if (match === '&amp;') return '&'
    if (hex !== undefined) {
      const code = parseInt(hex, 16)
      try {
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
      } catch {
        return match
      }
    }
    if (dec !== undefined) {
      const code = parseInt(dec, 10)
      try {
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
      } catch {
        return match
      }
    }
    return match
  })
}

/** Escapes text for XML element text content. */
export function escapeXmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Escapes text for XML attribute values. */
export function escapeXmlAttr(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // A tab, newline or carriage return left raw here still round-trips through token-goat's own parser, but any conforming XML reader normalises whitespace in an attribute value to spaces, so serialized output meant something different from the document it came from. Numeric references survive that normalisation.
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;')
    .replace(/\t/g, '&#x9;')
}

/** Fast, generic, secure XML tokenizer and tree builder without external entity loading. Handles elements, attributes, self-closing tags, CDATA, comments, processing instructions, and DOCTYPE. */
export function parseXml(xmlText: string): XmlNode {
  const { root } = parseXmlTree(xmlText)
  if (!root) {
    throw new Error('No valid XML root element found')
  }
  return root
}

/** The text of the first `<!DOCTYPE ...>` declaration, or null when none opens or the first one never closes. Read by hand, one character once: a quoted literal and an internal subset (`[...]`) may hold a `>`, and a stray `]` or an unclosed quote or subset ends the search. A pattern for this took time exponential in the number of bracket groups on a hostile document. */
function scanDoctype(scanText: string): string | null {
  const open = /<!DOCTYPE\s+/i.exec(scanText)
  if (open === null) return null
  const start = open.index + open[0].length
  let i = start
  while (i < scanText.length) {
    const ch = scanText[i]!
    if (ch === '>') return scanText.slice(start, i).trim()
    if (ch === '"' || ch === "'") {
      const close = scanText.indexOf(ch, i + 1)
      if (close < 0) return null
      i = close + 1
    } else if (ch === '[') {
      const close = scanText.indexOf(']', i + 1)
      if (close < 0) return null
      i = close + 1
    } else if (ch === ']') {
      return null
    } else {
      i++
    }
  }
  return null
}

export function parseXmlTree(xmlText: string): {
  root: XmlNode | null
  /** Every top-level element in document order; `root` is the first. */
  roots: XmlNode[]
  namespaces: Record<string, string>
  doctype: string | null
  totalElements: number
} {
  // `line` is reported against the document the caller passed, so the prefix trimmed off here has to be counted rather than forgotten: an element three blank lines down was reported as being on line 1.
  const leadingTrim = xmlText.length - xmlText.trimStart().length
  let text = xmlText.trim()
  let lineOffset = (xmlText.slice(0, leadingTrim).match(/\n/g) ?? []).length
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1) // Strip BOM

  const namespaces: Record<string, string> = {}
  let totalElements = 0

  const scanText = xmlTokenScanText(text)

  // Match DOCTYPE if present
  const doctype = scanDoctype(scanText)

  function parseAttributes(attrString: string): Record<string, string> {
    const attrs: Record<string, string> = {}
    // The rule below guards against a class that can match half a grapheme, which is exactly what an XML name class must do: the NameChar production lists the combining marks U+0300-U+036F and the zero-width joiner U+200D as name characters in their own right, and an astral name matches as its two code units. Matching per code unit is the intent, not an oversight.
    // eslint-disable-next-line no-misleading-character-class, regexp/no-super-linear-backtracking
    const attrRegex = new RegExp(`(${XML_NAME})(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+)))?`, 'g')
    let m: RegExpExecArray | null
    while ((m = attrRegex.exec(attrString)) !== null) {
      const name = m[1]!
      const rawVal = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] ?? ''
      const val = decodeXmlEntities(rawVal)
      attrs[name] = val
      if (name === 'xmlns' || name.startsWith('xmlns:')) {
        namespaces[name] = val
      }
    }
    return attrs
  }

  // Tokenize elements, comments, CDATA, and processing instructions.

  const stack: XmlNode[] = []
  let rootNode: XmlNode | null = null
  const roots: XmlNode[] = []
  let lastIndex = 0
  let lineScan = 0

  for (const { match, end: tokenEnd } of xmlTokens(scanText)) {
    const fullMatch = match[0]!
    const isClosing = match[1] === '/'
    const tagName = match[2]
    const attrText = match[3] ?? ''
    const isSelfClosing = match[4] === '/' || fullMatch.endsWith('/>')
    const cdataContent = match[5]

    // Capture text preceding the tag
    if (stack.length > 0 && match.index > lastIndex) {
      // Verbatim, and with no separator invented between chunks. Trimming each chunk and joining with a space turned `a<!--x-->b` into `a b` and threw away the spaces in `<![CDATA[ a ]]>`, which is the one thing CDATA exists to keep. A chunk that is nothing but whitespace is dropped, because that is the indentation of a pretty-printed document rather than content anybody asked for.
      const raw = text.slice(lastIndex, match.index)
      if (raw.trim()) {
        appendNodeText(stack[stack.length - 1]!, decodeXmlEntities(raw))
      }
    }

    if (cdataContent !== undefined) {
      if (stack.length > 0) {
        appendNodeText(stack[stack.length - 1]!, cdataContent)
      }
      lastIndex = tokenEnd
      continue
    }

    if (!tagName) {
      // Comment, PI, or DOCTYPE
      lastIndex = tokenEnd
      continue
    }

    // Counted forward from the previous tag rather than by rescanning the whole prefix each time: the rescan made an otherwise ordinary large document quadratic, so doubling the element count quadrupled the time.
    while (lineScan < match.index) {
      if (text.charCodeAt(lineScan) === 10) lineOffset++
      lineScan++
    }
    const line = lineOffset + 1

    let endScan = match.index
    let endLineOffset = lineOffset
    while (endScan < tokenEnd) {
      if (text.charCodeAt(endScan) === 10) endLineOffset++
      endScan++
    }
    const tagEndLine = endLineOffset + 1

    if (isClosing) {
      if (stack.length > 0) {
        let popIdx = stack.length - 1
        while (popIdx >= 0 && stack[popIdx]!.tag !== tagName) {
          popIdx--
        }
        if (popIdx >= 0) {
          while (stack.length > popIdx) {
            const popped = stack.pop()!
            popped.lineEnd = tagEndLine
          }
        }
      }
    } else {
      totalElements++
      const attrs = parseAttributes(attrText)
      const newNode: XmlNode = {
        tag: tagName,
        attributes: attrs,
        children: [],
        text: '',
        line,
        lineEnd: isSelfClosing ? tagEndLine : line,
      }

      if (stack.length === 0) {
        if (!rootNode) rootNode = newNode
        roots.push(newNode)
      } else {
        const parent = stack[stack.length - 1]!
        parent.children.push(newNode)
        parent.mixed?.push(newNode)
      }

      if (!isSelfClosing) {
        stack.push(newNode)
      }
    }

    lastIndex = tokenEnd
  }

  while (stack.length > 0) {
    const unclosed = stack.pop()!
    if (!unclosed.lineEnd || unclosed.lineEnd < unclosed.line) {
      unclosed.lineEnd = unclosed.line
    }
  }

  return { root: rootNode, roots, namespaces, doctype, totalElements }
}

/** Builds a structural outline of an XML document bounded by maxDepth. */
export function outlineXml(xmlText: string, opts: { maxDepth?: number } = {}): XmlOutlineSummary {
  const maxDepth = opts.maxDepth ?? 4
  const { root, namespaces, doctype, totalElements } = parseXmlTree(xmlText)
  if (!root) {
    throw new Error('No valid XML root element found')
  }

  const uniqueTags = new Set<string>()
  let maxTreeDepth = 1

  function buildElementOutline(node: XmlNode, currentDepth: number): XmlOutlineElement {
    uniqueTags.add(node.tag)
    if (currentDepth > maxTreeDepth) maxTreeDepth = currentDepth

    const keyAttrs: Record<string, string> = {}
    for (const [k, v] of Object.entries(node.attributes)) {
      if (!k.startsWith('xmlns')) {
        keyAttrs[k] = v
      }
    }

    const children: XmlOutlineElement[] = []
    if (currentDepth < maxDepth) {
      // Maps, not plain objects: a tag named constructor or toString would read an inherited property as its count.
      const tagCounts = new Map<string, number>()
      for (const child of node.children) {
        tagCounts.set(child.tag, (tagCounts.get(child.tag) ?? 0) + 1)
      }

      const seenByTag = new Map<string, number>()
      for (const child of node.children) {
        const count = tagCounts.get(child.tag) ?? 0
        const seen = seenByTag.get(child.tag) ?? 0
        seenByTag.set(child.tag, seen + 1)
        if (count > 5 && seen >= 3) {
          if (seen === 3) {
            children.push({
              tag: `... (${countNoun(count - 3, `more <${child.tag}> element`)})`,
              attributes: {},
              childCount: 0,
              children: [],
              textLength: 0,
            })
          }
          continue
        }
        children.push(buildElementOutline(child, currentDepth + 1))
      }
    }

    return {
      tag: node.tag,
      attributes: keyAttrs,
      childCount: node.children.length,
      children,
      textLength: node.text.length,
    }
  }

  const tree = buildElementOutline(root, 1)

  return {
    rootTag: root.tag,
    namespaces,
    doctype,
    totalElements,
    uniqueTags: Array.from(uniqueTags).sort(),
    maxDepth: maxTreeDepth,
    tree,
  }
}

/** Formats an XML outline into a clean, human-readable hierarchy. */
export function formatXmlOutline(summary: XmlOutlineSummary): string {
  const lines: string[] = []
  lines.push(
    `Root element: <${displaySafeText(summary.rootTag)}> (${summary.totalElements} total elements, ${summary.uniqueTags.length} unique tags in the outline, max depth ${summary.maxDepth} in the outline)`,
  )

  if (summary.doctype) {
    lines.push(`DOCTYPE: ${displaySafeText(summary.doctype)}`)
  }

  const nsKeys = Object.keys(summary.namespaces)
  if (nsKeys.length > 0) {
    lines.push('Namespaces:')
    // Both halves are the document's own bytes: an XML author picks the namespace prefix as freely as the URI beside it, and this line is token-goat's own summary rather than a reproduction of the markup. Held in bare locals, which the display-safe sink guard cannot see by design, so the coverage for this pair is the end-to-end test that runs the built binary.
    for (const [k, v] of Object.entries(summary.namespaces)) {
      lines.push(`  ${displaySafeText(k)}: ${displaySafeText(v)}`)
    }
  }

  lines.push('')
  lines.push('Element hierarchy:')

  function renderNode(node: XmlOutlineElement, indent: number) {
    const pad = '  '.repeat(indent)
    const attrParts: string[] = []
    const attrKeys = Object.keys(node.attributes)

    for (const [k, v] of Object.entries(node.attributes)) {
      if (
        ['id', 'name', 'type', 'key', 'class', 'code', 'status', 'value'].includes(k.toLowerCase()) ||
        attrKeys.length <= 3
      ) {
        // Truncate first, then escape: the cap is on what the document supplied, so measuring it after an escape would let a value shrink or grow depending on what it happened to carry.
        const valPreview = v.length > 35 ? `${v.slice(0, 32)}...` : v
        attrParts.push(`${displaySafeText(k)}="${displaySafeText(escapeXmlAttr(valPreview))}"`)
      }
    }

    const attrStr = attrParts.length > 0 ? ` [${attrParts.join(' ')}]` : ''
    const countStr =
      node.childCount > 0
        ? ` (${node.childCount} children)`
        : node.textLength > 0
          ? ` (~${node.textLength} chars text)`
          : ' (empty)'

    lines.push(`${pad}<${displaySafeText(node.tag)}>${attrStr}${countStr}`)

    for (const child of node.children) {
      renderNode(child, indent + 1)
    }
  }

  renderNode(summary.tree, 0)

  return lines.join('\n')
}

export interface XmlQueryResult {
  items: XmlNode[]
  attributeValues?: string[]
  attributeNodes?: Array<{ value: string; node: XmlNode; attrName: string }> | undefined
  fanned: boolean
}

/** Tries to decode entity-encoded or embedded XML content and format it. */
export function tryDecodeEmbeddedXml(
  content: string,
  opts: { maxLines?: number } = {},
): { decoded: boolean; text: string } {
  const maxLines = opts.maxLines ?? 60
  if (!content || typeof content !== 'string') return { decoded: false, text: content }

  let candidate = content.trim()
  const hadEntities = candidate.includes('&lt;') && candidate.includes('&gt;')
  if (hadEntities) {
    candidate = decodeXmlEntities(candidate).trim()
  }

  if (!candidate.startsWith('<') || !candidate.endsWith('>')) {
    return { decoded: false, text: content }
  }

  try {
    const { roots } = parseXmlTree(candidate)
    if (roots.length === 0) return { decoded: false, text: content }

    const formatted = roots.map((r) => serializeXmlNode(r, 0)).join('\n')
    const lines = formatted.split('\n')
    if (lines.length > maxLines) {
      const bounded = lines.slice(0, maxLines)
      bounded.push(`... (${countNoun(lines.length - maxLines, 'more line')} of decoded embedded XML elided; bounded)`)
      return { decoded: true, text: bounded.join('\n') }
    }
    return { decoded: true, text: formatted }
  } catch {
    return { decoded: false, text: content }
  }
}

/** Serializes an XmlNode back to a formatted XML string. */
export function serializeXmlNode(
  node: XmlNode,
  indent = 0,
  opts: { decodeEmbedded?: boolean; maxLines?: number } = {},
): string {
  const pad = '  '.repeat(indent)
  const attrParts: string[] = []
  for (const [k, v] of Object.entries(node.attributes)) {
    if (opts.decodeEmbedded) {
      const decodedAttr = tryDecodeEmbeddedXml(v, { maxLines: 20 })
      if (decodedAttr.decoded) {
        attrParts.push(`${k}="[Embedded XML: ${v.length} chars]"`)
        continue
      }
    }
    attrParts.push(`${k}="${escapeXmlAttr(v)}"`)
  }
  const attrStr = attrParts.length > 0 ? ' ' + attrParts.join(' ') : ''

  let textContent = node.text
  let decodedTextBanner = ''
  if (opts.decodeEmbedded && textContent) {
    const decoded = tryDecodeEmbeddedXml(
      textContent,
      opts.maxLines !== undefined ? { maxLines: opts.maxLines } : {},
    )
    if (decoded.decoded) {
      textContent = decoded.text
        .split('\n')
        .map((l) => `${pad}  ${l}`)
        .join('\n')
      decodedTextBanner = `${pad}  <!-- [Decoded Embedded XML] -->\n`
    } else {
      textContent = `${pad}  ${escapeXmlText(textContent)}`
    }
  } else if (textContent) {
    textContent = `${pad}  ${escapeXmlText(textContent)}`
  }

  if (node.children.length === 0 && !node.text) {
    return `${pad}<${node.tag}${attrStr}/>`
  }

  if (node.children.length === 0) {
    if (decodedTextBanner) {
      return `${pad}<${node.tag}${attrStr}>\n${decodedTextBanner}${textContent}\n${pad}</${node.tag}>`
    }
    return `${pad}<${node.tag}${attrStr}>${escapeXmlText(node.text)}</${node.tag}>`
  }

  const lines: string[] = []
  lines.push(`${pad}<${node.tag}${attrStr}>`)
  // A decoded embedded-XML body replaces the text wholesale, so it keeps the banner path below rather than being split around the children.
  if (node.mixed !== undefined && !decodedTextBanner) {
    for (const part of node.mixed) {
      lines.push(typeof part === 'string' ? `${pad}  ${escapeXmlText(part)}` : serializeXmlNode(part, indent + 1, opts))
    }
    lines.push(`${pad}</${node.tag}>`)
    return lines.join('\n')
  }
  if (node.text) {
    if (decodedTextBanner) {
      lines.push(decodedTextBanner.trimEnd())
      lines.push(textContent)
    } else {
      lines.push(`${pad}  ${escapeXmlText(node.text)}`)
    }
  }
  for (const child of node.children) {
    lines.push(serializeXmlNode(child, indent + 1, opts))
  }
  lines.push(`${pad}</${node.tag}>`)
  return lines.join('\n')
}

function parentMap(root: XmlNode): Map<XmlNode, XmlNode> {
  const map = new Map<XmlNode, XmlNode>()
  function walk(n: XmlNode) {
    for (const c of n.children) {
      map.set(c, n)
      walk(c)
    }
  }
  walk(root)
  return map
}

function uniqueInDocumentOrder(nodes: XmlNode[], root: XmlNode): XmlNode[] {
  const order = new Map<XmlNode, number>()
  for (const n of [root, ...getAllDescendants(root)]) order.set(n, order.size)
  return [...new Set(nodes)].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
}

function getAllDescendants(node: XmlNode): XmlNode[] {
  const desc: XmlNode[] = []
  function walk(n: XmlNode) {
    for (const c of n.children) {
      desc.push(c)
      walk(c)
    }
  }
  walk(node)
  return desc
}

/** Converts an XmlNode into a clean JSON-serializable object/value. */
export function xmlNodeToJson(
  node: XmlNode,
  opts: { withLines?: boolean; decodeEmbedded?: boolean } = {},
): unknown {
  const hasAttrs = Object.keys(node.attributes).length > 0
  const hasChildren = node.children.length > 0

  if (!hasChildren && !hasAttrs) {
    if (opts.withLines) {
      return {
        lineStart: node.line,
        lineEnd: node.lineEnd,
        value: node.text,
      }
    }
    return node.text
  }

  const result: Record<string, unknown> = {}
  if (opts.withLines) {
    result['lineStart'] = node.line
    result['lineEnd'] = node.lineEnd
  }

  for (const [k, v] of Object.entries(node.attributes)) {
    result[`@${k}`] = v
  }

  const childGroups = new Map<string, XmlNode[]>()
  for (const child of node.children) {
    const existing = childGroups.get(child.tag)
    if (existing !== undefined) {
      existing.push(child)
    } else {
      childGroups.set(child.tag, [child])
    }
  }

  for (const [tag, group] of childGroups) {
    if (group.length === 1) {
      result[tag] = xmlNodeToJson(group[0]!, opts)
    } else {
      result[tag] = group.map((c) => xmlNodeToJson(c, opts))
    }
  }

  if (node.text) {
    if (opts.decodeEmbedded) {
      const decoded = tryDecodeEmbeddedXml(node.text, { maxLines: 50 })
      if (decoded.decoded) {
        result['#decodedXml'] = decoded.text
      }
    }
    result['#text'] = node.text
  }

  return result
}

/** Queries XML nodes matching the path or XPath selector. */
export function queryXml(
  xmlText: string,
  pathStr: string,
  opts: { xpath?: string } = {},
): XmlQueryResult {
  const { root } = parseXmlTree(xmlText)
  if (!root) {
    throw new Error('No valid XML root element found')
  }

  const queryExpression = (opts.xpath ?? pathStr).trim()
  const isXpath = opts.xpath !== undefined
  const steps = parseXmlPath(queryExpression, { oneBased: isXpath, dotSeparates: !isXpath, strict: isXpath })
  if (steps.length === 0) {
    return { items: [root], fanned: false }
  }

  let currentCandidates: XmlNode[] = [root]
  let hasFanned = false
  let isAtRootLevel = true

  for (let sIdx = 0; sIdx < steps.length; sIdx++) {
    const step = steps[sIdx]!

    if (step.attributeSelect !== undefined) {
      const attrVals: string[] = []
      const attrNodes: Array<{ value: string; node: XmlNode; attrName: string }> = []
      const attrName = step.attributeSelect
      // `//@id` and `a//@id` read the attributes of every descendant-or-self element, not only the candidates themselves.
      const attrOwners = step.isRecursive ? uniqueInDocumentOrder(currentCandidates.flatMap((c) => [c, ...getAllDescendants(c)]), root) : currentCandidates
      for (const cand of attrOwners) {
        if (attrName === '*') {
          for (const [k, v] of Object.entries(cand.attributes)) {
            attrVals.push(v)
            attrNodes.push({ value: v, node: cand, attrName: k })
          }
        } else {
          const val = getAttrValue(cand, attrName)
          if (val !== undefined) {
            attrVals.push(val)
            attrNodes.push({ value: val, node: cand, attrName })
          }
        }
      }
      return {
        items: currentCandidates,
        attributeValues: attrVals,
        attributeNodes: attrNodes,
        fanned: hasFanned || attrVals.length > 1,
      }
    }

    const nextCandidates: XmlNode[] = []

    const evaluateOnCurrentNode =
      isAtRootLevel &&
      !step.isRecursive &&
      matchTag(root.tag, step.tag)
    isAtRootLevel = false

    for (const cand of currentCandidates) {
      let targets: XmlNode[]
      if (evaluateOnCurrentNode) {
        targets = [cand]
      } else if (step.isRecursive) {
        // Only the leading `//` is descendant-or-self of the document; a later `a//b` is descendant::b, so a candidate never matches its own name.
        targets = sIdx === 0 ? [cand, ...getAllDescendants(cand)] : getAllDescendants(cand)
      } else {
        targets = cand.children
      }

      let matching = targets.filter((c) => matchTag(c.tag, step.tag))
      // A recursive step's candidates are children of many parents, and an XPath position counts within each parent.
      const parentOf = isXpath && step.isRecursive ? parentMap(cand) : undefined

      const preds =
        step.predicates && step.predicates.length > 0
          ? step.predicates
          : step.attributeFilter
            ? [
                {
                  kind: 'attrEquals' as const,
                  name: step.attributeFilter.name,
                  value: step.attributeFilter.value ?? '',
                  ...(step.attributeFilter.notEqual ? { notEqual: true } : {}),
                },
              ]
            : step.index !== undefined
              ? [{ kind: 'index' as const, index: step.index }]
              : step.allIndices
                ? [{ kind: 'all' as const }]
                : []

      for (const pred of preds) {
        if (pred.kind === 'index' && parentOf !== undefined) {
          const groups = new Map<XmlNode | null, XmlNode[]>()
          for (const m of matching) {
            const key = parentOf.get(m) ?? null
            const g = groups.get(key)
            if (g) g.push(m)
            else groups.set(key, [m])
          }
          const kept = new Set<XmlNode>()
          for (const g of groups.values()) {
            const idx = pred.index < 0 ? g.length + pred.index : pred.index
            if (idx >= 0 && idx < g.length) kept.add(g[idx]!)
          }
          matching = matching.filter((m) => kept.has(m))
        } else if (pred.kind === 'index') {
          const total = matching.length
          const idx = pred.index < 0 ? total + pred.index : pred.index
          if (idx >= 0 && idx < total) {
            matching = [matching[idx]!]
          } else {
            matching = []
          }
        } else if (pred.kind === 'all') {
          hasFanned = true
        } else {
          const total = matching.length
          matching = matching.filter((node, idx) => evalPredicate(node, pred, idx, total))
        }
      }

      if (
        matching.length > 1 ||
        step.allIndices ||
        step.attributeFilter !== undefined ||
        (step.predicates && step.predicates.length > 0 && step.predicates[0]?.kind !== 'index')
      ) {
        hasFanned = true
      }
      pushAll(nextCandidates, matching)
    }

    // A node reachable from several candidates (nested `//a//b`) is one node of the result set: dedupe, in document order.
    currentCandidates = step.isRecursive && currentCandidates.length > 1 ? uniqueInDocumentOrder(nextCandidates, root) : nextCandidates
  }

  return { items: currentCandidates, fanned: hasFanned || currentCandidates.length > 1 }
}

