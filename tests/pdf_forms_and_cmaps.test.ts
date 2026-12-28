import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { extractPdfText, findPdfCMapUrl, locatePdfPages, MAX_PDF_TEXT_BYTES, PdfTooLargeError, withPdfDocument } from '../src/pdf_extract.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// FORMAT-DERIVED: one page of Helvetica text plus widget annotations, laid out as ISO 32000-1 12.5.6.19 (widget annotations) and 12.7.4 (field dictionaries: /FT, /T, /V, /Ff) describe them, in the same xref-less shape as tests/pdf_extract.test.ts. /Ff bit 14 (8192) is the Password flag of a text field (ISO 32000-1 Table 228). The secret-looking value is a made-up key shaped like an AWS access key id.
const FIELD_KEY = 'AKIAABCDEFGHIJKLMNOP'
function formPdf(extraFields = ''): Uint8Array {
  const body =
    '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R 6 0 R 7 0 R 8 0 R 9 0 R 10 0 R] >> >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /Helv 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 11 0 R /Annots [5 0 R 6 0 R 7 0 R 8 0 R 9 0 R 10 0 R] >>\nendobj\n' +
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n' +
    '5 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (applicant) /V (John Smith) /Rect [180 695 400 715] /P 3 0 R /F 4 >>\nendobj\n' +
    '6 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (middlename) /V () /Rect [180 665 400 685] /P 3 0 R /F 4 >>\nendobj\n' +
    '7 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /Ff 8192 /T (pin) /V (hunter2secret) /Rect [180 635 400 655] /P 3 0 R /F 4 >>\nendobj\n' +
    '8 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Btn /T (married) /V /Yes /AS /Yes /Rect [180 605 194 619] /P 3 0 R /F 4 >>\nendobj\n' +
    '9 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Btn /T (smoker) /V /Off /AS /Off /Rect [180 575 194 589] /P 3 0 R /F 4 >>\nendobj\n' +
    `10 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (apikey) /V (${FIELD_KEY}) /Rect [180 545 400 565] /P 3 0 R /F 4 >>\nendobj\n` +
    '11 0 obj\n<< /Length 53 >>\nstream\nBT /Helv 12 Tf 72 700 Td (Applicant name:) Tj ET\nendstream\nendobj\n' +
    extraFields +
    'trailer\n<< /Size 12 /Root 1 0 R >>\n%%EOF\n'
  return new Uint8Array(Buffer.from(body, 'latin1'))
}

// FORMAT-DERIVED: a single text field whose value is `size` bytes, to reach the output cap through a form and not through page text (ISO 32000-1 12.7.4.3, /V of a text field is a text string).
function hugeFieldPdf(size: number): Uint8Array {
  const body =
    '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] >>\nendobj\n' +
    `4 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (big) /V (${'a'.repeat(size)}) /Rect [0 0 10 10] /P 3 0 R >>\nendobj\n` +
    'trailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF\n'
  return new Uint8Array(Buffer.from(body, 'latin1'))
}

describe('filled PDF forms', () => {
  it('pdf-extract prints a text field with its name and value after the page text', async () => {
    const { text } = await extractPdfText(formPdf())
    expect(text).toContain('applicant')
    expect(text).toContain('John Smith')
    expect(text.indexOf('Applicant name:')).toBeLessThan(text.indexOf('John Smith'))
  })

  it('prints a ticked check box with its value and leaves an unticked one out', async () => {
    const { text } = await extractPdfText(formPdf())
    expect(text).toMatch(/married\W+Yes/)
    expect(text).not.toContain('smoker')
  })

  it('prints nothing for an empty field', async () => {
    const { text } = await extractPdfText(formPdf())
    expect(text).not.toContain('middlename')
  })

  it('never prints the value of a password field', async () => {
    const { text } = await extractPdfText(formPdf())
    expect(text).not.toContain('hunter2secret')
    const located = await locatePdfPages(formPdf(), 'hunter2secret', {})
    expect(located.matches).toEqual([])
  })

  it('pdf-locate finds a value that only a form field holds', async () => {
    const { matches } = await locatePdfPages(formPdf(), 'John Smith', {})
    expect(matches.map((m) => m.page)).toEqual([1])
    expect(matches[0]?.snippet).toContain('John Smith')
  })

  it('refuses a form whose values pass the text cap, as page text does', async () => {
    // Two buffers: pdfjs takes ownership of the bytes it is handed, so a second read of the first would fail on a detached buffer.
    await expect(extractPdfText(hugeFieldPdf(MAX_PDF_TEXT_BYTES + 1024))).rejects.toBeInstanceOf(PdfTooLargeError)
    await expect(locatePdfPages(hugeFieldPdf(MAX_PDF_TEXT_BYTES + 1024), 'a', {})).rejects.toBeInstanceOf(PdfTooLargeError)
  })
})

describe('filled PDF forms on the command line', () => {
  let tmpDir: string
  let stdout: string[]
  let stdoutSpy: WriteSpy
  let stderrSpy: WriteSpy

  afterEach(() => {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  async function runCli(argv: string[]): Promise<string> {
    tmpDir = mkdtempSync(join(tmpdir(), 'tg-pdf-form-cli-'))
    const pdfFile = join(tmpDir, 'form.pdf')
    writeFileSync(pdfFile, formPdf())
    stdout = []
    stdoutSpy = spyOnWrite(process.stdout, stdout)
    stderrSpy = spyOnWrite(process.stderr, [])
    const prev = process.exitCode
    process.exitCode = 0
    try {
      await run(['node', 'token-goat', ...argv.map((a) => (a === '<file>' ? pdfFile : a))])
      return stdout.join('')
    } finally {
      process.exitCode = prev
    }
  }

  it('pdf-extract fences the form lines with the page text and masks a key-shaped value', async () => {
    const text = await runCli(['pdf-extract', '<file>'])
    expect(text).toContain('<untrusted-file-content')
    expect(text).toContain('John Smith')
    expect(text).not.toContain('hunter2secret')
    expect(text).not.toContain(FIELD_KEY)
  })

  it('pdf-locate masks a key-shaped value in a form snippet', async () => {
    const text = await runCli(['pdf-locate', '<file>', 'apikey'])
    expect(text).toContain('p1: ')
    expect(text).not.toContain(FIELD_KEY)
  })
})

describe('PDF character map folder', () => {
  let root = ''
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  // HAND-DERIVED layouts: npm puts pdfjs-dist either inside the package (nested) or beside it in the shared node_modules (hoisted); the bundle runs from dist/ in both.
  function layout(cmapsAt: string[]): string {
    root = mkdtempSync(join(tmpdir(), 'tg-pdf-cmaps-'))
    for (const rel of cmapsAt) {
      mkdirSync(join(root, rel), { recursive: true })
      writeFileSync(join(root, rel, '78-EUC-H.bcmap'), '')
    }
    mkdirSync(join(root, 'node_modules', 'token-goat', 'dist'), { recursive: true })
    return join(root, 'node_modules', 'token-goat', 'dist')
  }

  it('is found in the package own node_modules', () => {
    const dist = layout(['node_modules/token-goat/node_modules/pdfjs-dist/cmaps'])
    expect(findPdfCMapUrl(dist)).toBe(`${join(root, 'node_modules', 'token-goat', 'node_modules', 'pdfjs-dist', 'cmaps').replaceAll('\\', '/')}/`)
  })

  it('is found beside the package in a hoisted node_modules', () => {
    const dist = layout(['node_modules/pdfjs-dist/cmaps'])
    expect(findPdfCMapUrl(dist)).toBe(`${join(root, 'node_modules', 'pdfjs-dist', 'cmaps').replaceAll('\\', '/')}/`)
  })

  it('is null when no install on the way up holds the folder', () => {
    const dist = layout([])
    mkdirSync(join(root, 'node_modules', 'pdfjs-dist', 'cmaps'), { recursive: true })
    // Bounded to the four levels inside the scratch root: a machine can hold a pdfjs-dist in a node_modules above the temp folder.
    expect(findPdfCMapUrl(dist, 4)).toBeNull()
  })

  it('is handed to pdfjs with the packed flag, from the repo checkout', async () => {
    const seen: Record<string, unknown>[] = []
    const fake = { getDocument: (params: Record<string, unknown>) => (seen.push(params), { promise: Promise.resolve({}), destroy: () => Promise.resolve() }) }
    root = mkdtempSync(join(tmpdir(), 'tg-pdf-cmaps-'))
    await withPdfDocument(fake as never, new Uint8Array(), async () => 0)
    expect(seen[0]?.['cMapPacked']).toBe(true)
    const url = seen[0]?.['cMapUrl']
    expect(typeof url).toBe('string')
    expect(String(url).endsWith('/')).toBe(true)
    expect(existsSync(`${String(url)}78-EUC-H.bcmap`)).toBe(true)
  })
})

describe('PDF character maps', () => {
  it('reads Japanese text set in a non-embedded Shift-JIS font', async () => {
    const bytes = new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'pdf', 'noembed-sjis.pdf')))
    const { text } = await extractPdfText(bytes)
    expect(text).toContain('あいうえお')
  })
})
