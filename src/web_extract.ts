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

// Loaded on first use: only the two hook paths that convert HTML pay for html-to-text, so the startup load stays free of it.
export async function extractCleanText(html: string): Promise<string> {
  const { htmlToText } = await import('html-to-text')
  return htmlToText(html, {
    wordwrap: false,
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'script', format: 'skip' },
      { selector: 'style', format: 'skip' },
    ],
  }).trim()
}
