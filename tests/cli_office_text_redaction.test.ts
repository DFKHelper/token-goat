// Regression: transcript-outline printed its speaker names and marker previews, and pdf-meta its title and author, without the redaction and fencing every sibling document command applies (pdf-outline, docx-outline, pptx-outline). A subtitle or a PDF info field can carry a credential a speaker pasted, and the outline then reached the model verbatim. Fixtures are FORMAT-DERIVED: the WebVTT cue shape follows transcript_extract.ts's own parser, and the AWS key id is the documented AKIA form (secret_redact.ts's aws_access_key pattern).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runCliExitCode } from './helpers/run-cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const KEY = 'AKIAIOSFODNN7EXAMPLE'
const VTT_WITH_KEY = `WEBVTT

00:00:00.000 --> 00:00:02.000
<v Dana>Use the key ${KEY} for the staging bucket

00:00:03.000 --> 00:00:05.000
<v Lee>Thanks, noted
`

let tmpDir: string | undefined
let stdout: string[] = []
let stderr: string[] = []
let stdoutSpy: WriteSpy | undefined
let stderrSpy: WriteSpy | undefined

afterEach(() => {
  stdoutSpy?.mockRestore()
  stderrSpy?.mockRestore()
  if (tmpDir !== undefined) rmSync(tmpDir, { recursive: true, force: true })
  tmpDir = undefined
})

async function runCapturing(argv: (file: string) => string[], fileName: string, data: string): Promise<string> {
  tmpDir = mkdtempSync(join(tmpdir(), 'tg-office-redact-'))
  const file = join(tmpDir, fileName)
  writeFileSync(file, data)
  stdout = []
  stdoutSpy = spyOnWrite(process.stdout, stdout)
  stderr = []
  stderrSpy = spyOnWrite(process.stderr, stderr)
  const code = await runCliExitCode(argv(file))
  expect(code).toBe(0)
  return stdout.join('')
}

// A one-page PDF whose Info dictionary carries the credential as its /Title. Object layout is FORMAT-DERIVED from cli_doc_extract_stats.test.ts's PDF_WITH_OUTLINE.
const PDF_WITH_KEY_TITLE = '%PDF-1.4\n' +
  '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n' +
  `4 0 obj\n<< /Title (Key ${KEY}) /Author (Lee) >>\nendobj\n` +
  'trailer\n<< /Size 5 /Root 1 0 R /Info 4 0 R >>\n%%EOF\n'

describe('pdf-meta redacts the title and author it prints', () => {
  it('text form does not print a credential from the Info title', async () => {
    const out = await runCapturing((f) => ['pdf-meta', f], 'doc.pdf', PDF_WITH_KEY_TITLE)
    expect(out).toContain('Pages: 1')
    expect(out).not.toContain(KEY)
  })

  it('--json form does not print a credential from the Info title, and stays valid JSON', async () => {
    const out = await runCapturing((f) => ['pdf-meta', f, '--json'], 'doc.pdf', PDF_WITH_KEY_TITLE)
    expect(out).not.toContain(KEY)
    expect(JSON.parse(out)).toHaveProperty('pageCount', 1)
  })
})

describe('transcript-outline redacts and fences the subtitle text it prints', () => {
  it('text form does not print a credential from a cue', async () => {
    const out = await runCapturing((f) => ['transcript-outline', f], 'meeting.vtt', VTT_WITH_KEY)
    expect(out).toContain('Duration:')
    expect(out).not.toContain(KEY)
  })

  it('--json form does not print a credential from a cue, and stays valid JSON', async () => {
    const out = await runCapturing((f) => ['transcript-outline', f, '--json'], 'meeting.vtt', VTT_WITH_KEY)
    expect(out).not.toContain(KEY)
    const parsed = JSON.parse(out) as { markers: Array<{ preview: string }> }
    expect(Array.isArray(parsed.markers)).toBe(true)
  })
})
