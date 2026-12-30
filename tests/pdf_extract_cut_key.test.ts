/** `pdf-extract` redacts each page as a text of its own: a key that starts on one page and ends on a later one is hidden with the pages between, and a lone marker hides only its own page. Provenance: HAND-DERIVED synthetic key, markers built from parts; the real-PDF row feeds a hand-authored two-page PDF to the real extractor. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { extractPdfText } from '../src/pdf_extract.js'

const extractMock = vi.hoisted(() => vi.fn())
vi.mock('../src/read_commands.js', async (orig) => {
  const actual: Record<string, unknown> = await orig()
  return { ...actual, runPdfExtractText: extractMock }
})

const BEGIN = '-----BEGIN RSA PRIVATE ' + 'KEY-----'
const END = '-----END RSA PRIVATE ' + 'KEY-----'
const line = (tag: string): string => tag.padEnd(64, 'A')

async function printed(pageTexts: string[]): Promise<string> {
  extractMock.mockResolvedValue({ text: pageTexts.join('\n\n'), pageTexts, pageCount: pageTexts.length, pagesExtracted: pageTexts.length })
  const { cmdPdfExtract } = await import('../src/cli_office.js')
  let out = ''
  const origOut = process.stdout.write.bind(process.stdout)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { out += s; return true }
  try {
    await cmdPdfExtract(import.meta.filename, {})
  } finally {
    process.stdout.write = origOut
  }
  return out
}

describe('cmdPdfExtract: each page is redacted alone', () => {
  beforeEach(() => extractMock.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it('a page with a start marker and body but no end hides that page only', async () => {
    const out = await printed([`first page text\n${BEGIN}\n${line('HALFA')}`, 'second page is plain'])
    expect(out).not.toContain('HALFA')
    expect(out).toContain('second page is plain')
  })

  it('a page with body and an end marker but no start hides that page only (--pages 2 of a two-page key)', async () => {
    const out = await printed([`${line('HALFB')}\n${END}\nafter the key`])
    expect(out).not.toContain('HALFB')
  })

  it('a three-page key printed whole hides the middle page, which has no marker', async () => {
    const out = await printed([`intro\n${BEGIN}\n${line('P1')}`, `${line('P2MIDDLE')}\nplain words`, `${line('P3')}\n${END}\noutro`])
    for (const n of ['P1', 'P2MIDDLE', 'P3', 'plain words']) expect(out).not.toContain(n)
  })

  it('a whole key on one page is hidden and the other pages stay', async () => {
    const out = await printed([`${BEGIN}\n${line('ONEPAGE')}\n${END}`, 'untouched page'])
    expect(out).not.toContain('ONEPAGE')
    expect(out).toContain('untouched page')
  })

  it('pages with no marker print byte for byte', async () => {
    const pages = ['page one has words', 'page two has more words']
    expect(await printed(pages)).toContain(pages.join('\n\n'))
  })
})

describe('extractPdfText: pageTexts', () => {
  it('holds each page and joins back to text', async () => {
    const one = (n: number): string => `3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 200 200] /Contents ${n} 0 R >>\nendobj\n`
    const content = (n: number, word: string): string => `${n} 0 obj\n<< /Length 40 >>\nstream\nBT /F1 24 Tf 20 100 Td (${word}) Tj ET\nendstream\nendobj\n`
    void one
    const pdf = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 200 200] /Contents 5 0 R >>\nendobj\n4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n${content(5, 'AlphaPage')}6 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 200 200] /Contents 7 0 R >>\nendobj\n${content(7, 'BetaPage')}trailer\n<< /Size 8 /Root 1 0 R >>\n%%EOF\n`
    const result = await extractPdfText(new Uint8Array(Buffer.from(pdf)))
    expect(result.pageTexts).toHaveLength(2)
    expect(result.pageTexts?.[0]).toContain('AlphaPage')
    expect(result.pageTexts?.[1]).toContain('BetaPage')
    expect(result.pageTexts?.join('\n\n')).toBe(result.text)
  })
})
