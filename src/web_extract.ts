/** HTML -> clean text extraction for fetched web content, so a `WebFetch` body never lands in context as raw markup. Mirrors {@link ./image_shrink.js}'s "shrink before it reaches the model" contract, applied to text instead of pixels. */

const SNIFF_SCAN_CHARS = 8192
const HTML_START_RE = /^(?:<!doctype\s+html|<html[\s>]|<body[\s>])/i
const WHITE_SPACE_RE = /\s/

/** Index of the first character that is not a byte order mark, white space, a comment or an XML declaration. A comment or declaration never closed within the scan window ends the scan. */
function skipPrologue(head: string): number {
  let i = 0
  while (i < head.length) {
    if (head[i] === '\uFEFF' || WHITE_SPACE_RE.test(head[i] as string)) {
      i += 1
    } else if (head.startsWith('<!--', i)) {
      const end = head.indexOf('-->', i + 4)
      if (end < 0) return head.length
      i = end + 3
    } else if (head.startsWith('<?', i)) {
      const end = head.indexOf('?>', i + 2)
      if (end < 0) return head.length
      i = end + 2
    } else {
      break
    }
  }
  return i
}

/** No content-type header is available at the hook layer (only the raw body text) so sniffing the start of the body is the only signal available. The marker must open the document (after white space, a byte order mark, comments or an XML declaration): a source file or a note that merely mentions a tag is not a page. */
export function looksLikeHtml(body: string): boolean {
  const head = body.slice(0, SNIFF_SCAN_CHARS)
  return HTML_START_RE.test(head.slice(skipPrologue(head)))
}

interface DomNode {
  type: string
  name?: string
  children?: DomNode[]
}

interface TextBuilder {
  options: unknown
  picker: unknown
  metadata: unknown
  openBlock(options: { leadingLineBreaks: number }): void
  closeBlock(options: { trailingLineBreaks: number }): void
  addInline(text: string, options?: { noWordTransform?: boolean }): void
  toString(): string
}

type Walk = (nodes: DomNode[] | undefined, builder: TextBuilder) => void

const LAYOUT_TAGS = new Set(['table', 'div', 'ul', 'ol', 'dl', 'pre', 'blockquote', 'hr', 'form', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

function isCell(node: DomNode): boolean {
  return node.type === 'tag' && (node.name === 'td' || node.name === 'th')
}

/** True when a cell holds more than one line of content (a nested table, a list, a code block, a heading or several paragraphs), so it cannot share a line with its neighbours. */
function cellHoldsBlocks(cell: DomNode): boolean {
  let paragraphs = 0
  const stack = [...(cell.children ?? [])]
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type !== 'tag') continue
    if (LAYOUT_TAGS.has(node.name ?? '')) return true
    if (node.name === 'p' && ++paragraphs > 1) return true
    stack.push(...(node.children ?? []))
  }
  return false
}

/** One table row: a single line with the cells parted by ` | ` (a bar inside a cell is escaped), or, when any cell holds blocks, each cell as its own block in order. */
function formatRow(elem: DomNode, walk: Walk, builder: TextBuilder): void {
  const cells = (elem.children ?? []).filter(isCell)
  builder.openBlock({ leadingLineBreaks: 1 })
  if (cells.some(cellHoldsBlocks)) {
    for (const cell of cells) {
      builder.openBlock({ leadingLineBreaks: 1 })
      walk(cell.children, builder)
      builder.closeBlock({ trailingLineBreaks: 1 })
    }
  } else {
    const Builder = builder.constructor as unknown as new (options: unknown, picker: unknown, metadata: unknown) => TextBuilder
    const texts = cells.map((cell) => {
      const own = new Builder(builder.options, builder.picker, builder.metadata)
      walk(cell.children, own)
      return own.toString().replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|')
    })
    if (texts.some((text) => text !== '')) builder.addInline(texts.join(' | '), { noWordTransform: true })
  }
  builder.closeBlock({ trailingLineBreaks: 1 })
}

function formatTable(elem: DomNode, walk: Walk, builder: TextBuilder): void {
  builder.openBlock({ leadingLineBreaks: 2 })
  walk(elem.children, builder)
  builder.closeBlock({ trailingLineBreaks: 2 })
}

const HEADING_SPACING: Array<[string, number]> = [['h1', 3], ['h2', 3], ['h3', 3], ['h4', 2], ['h5', 2], ['h6', 2]]

// Loaded on first use: only the two hook paths that convert HTML pay for html-to-text, so the startup load stays free of it.
export async function extractCleanText(html: string): Promise<string> {
  const { htmlToText } = await import('html-to-text')
  const options = {
    wordwrap: false as const,
    formatters: { tgTable: formatTable, tgRow: formatRow },
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'script', format: 'skip' },
      { selector: 'style', format: 'skip' },
      { selector: 'table', format: 'tgTable' },
      { selector: 'tr', format: 'tgRow' },
      { selector: 'caption', format: 'block', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
      { selector: 'dt', format: 'block', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
      { selector: 'dd', format: 'block', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
      ...HEADING_SPACING.map(([selector, leadingLineBreaks]) => ({ selector, format: 'heading', options: { leadingLineBreaks, trailingLineBreaks: 2, uppercase: false } })),
    ],
  }
  return htmlToText(html, options).trim()
}
