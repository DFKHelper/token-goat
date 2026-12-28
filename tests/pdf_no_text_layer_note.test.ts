import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// FORMAT-DERIVED: two pages in the xref-less shape of tests/pdf_extract.test.ts (ISO 32000-1 7.5, 9.4.3). Page 1 has an empty content stream, as a scanned page whose picture was removed does; page 2 carries one Helvetica line. The line the commands print is the one `pdf-meta` prints for a file with no text layer.
const TWO_PAGE_PDF =
  '%PDF-1.4\n' +
  '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n' +
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >>\nendobj\n' +
  '4 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0 0 612 792] /Contents 7 0 R >>\nendobj\n' +
  '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n' +
  '6 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n' +
  '7 0 obj\n<< /Length 45 >>\nstream\nBT /F1 12 Tf 20 100 Td (beta summary) Tj ET\nendstream\nendobj\n' +
  'trailer\n<< /Size 8 /Root 1 0 R >>\n%%EOF\n'

const NO_TEXT_LINE = 'Text layer: no (likely scanned/image-only; pdf-extract will return little or no text)'

describe('pdf-extract and pdf-locate on pages with no text', () => {
  let tmpDir: string
  let stdout: string[]
  let stderr: string[]
  let stdoutSpy: WriteSpy
  let stderrSpy: WriteSpy

  afterEach(() => {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  async function runCli(argv: string[]): Promise<number | string | undefined> {
    tmpDir = mkdtempSync(join(tmpdir(), 'tg-pdf-notext-'))
    const pdfFile = join(tmpDir, 'doc.pdf')
    writeFileSync(pdfFile, Buffer.from(TWO_PAGE_PDF, 'latin1'))
    stdout = []
    stdoutSpy = spyOnWrite(process.stdout, stdout)
    stderr = []
    stderrSpy = spyOnWrite(process.stderr, stderr)
    const prev = process.exitCode
    process.exitCode = 0
    try {
      await run(['node', 'token-goat', ...argv.map((a) => (a === '<file>' ? pdfFile : a))])
      return process.exitCode
    } finally {
      process.exitCode = prev
    }
  }

  it('pdf-extract says there is no text layer when the pages it read hold no text', async () => {
    const code = await runCli(['pdf-extract', '<file>', '--pages', '1'])
    expect(code).toBe(0)
    expect(stderr.join('')).toContain(NO_TEXT_LINE)
  })

  it('pdf-extract stays quiet when any page it read holds text', async () => {
    const code = await runCli(['pdf-extract', '<file>'])
    expect(code).toBe(0)
    expect(stdout.join('')).toContain('beta summary')
    expect(stderr.join('')).not.toContain('Text layer')
  })

  it('pdf-locate says there is no text layer when the pages it scanned hold no text', async () => {
    const code = await runCli(['pdf-locate', '<file>', 'beta', '--pages', '1'])
    expect(code).toBe(0)
    expect(stdout.join('')).toContain('(no matches)')
    expect(stderr.join('')).toContain(NO_TEXT_LINE)
  })

  it('pdf-locate keeps its answer and exit code for a search that finds nothing in a PDF that has text', async () => {
    const code = await runCli(['pdf-locate', '<file>', 'zzzznope'])
    expect(code).toBe(0)
    expect(stdout.join('')).toContain('(no matches)')
    expect(stderr.join('')).toBe('')
  })

  it('pdf-locate does not add the line to a search that matched', async () => {
    const code = await runCli(['pdf-locate', '<file>', 'beta'])
    expect(code).toBe(0)
    expect(stdout.join('')).toContain('p2: ')
    expect(stderr.join('')).toBe('')
  })

  it('pdf-locate --json keeps its JSON on stdout and puts the line on stderr', async () => {
    const code = await runCli(['pdf-locate', '<file>', 'beta', '--pages', '1', '--json'])
    expect(code).toBe(0)
    expect(JSON.parse(stdout.join('')).matchCount).toBe(0)
    expect(stderr.join('')).toContain(NO_TEXT_LINE)
  })
})
