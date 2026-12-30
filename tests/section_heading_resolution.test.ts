// Which heading a name resolves to, and where insert-section writes: a false heading cuts a section short, a heading with another number answers for the wrong one.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdInsertSection } from '../src/cli_file_ops.js'
import { readSection } from '../src/section_reader.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let dir: string
let spy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sec-res-'))
  spy = spyOnWrite(process.stdout, [])
})

afterEach(() => {
  spy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function insertAfter(file: string, after: string, text: string): void {
  cmdInsertSection(file, { after, contentB64: Buffer.from(text, 'utf8').toString('base64') })
}

describe('a section is not cut short by a line that only looks like an underlined heading', () => {
  // Provenance: FORMAT-DERIVED from CommonMark 0.31.2 section 4.3 example 92 (`> Foo` then `---` is a quote and a rule); the file shape is the p50 finding, bug 2 (a quote line directly above a `---` line).
  const SETEXT = ['# Guide', '', '## Setup', '', '> Read this first.', '---', '', 'Text after the rule.', '', '## Usage', '', 'Use it.', ''].join('\n')

  it('reads the whole section up to the next real heading', () => {
    const file = path.join(dir, 'setext.md')
    fs.writeFileSync(file, SETEXT)
    const result = readSection(file, 'Setup')
    expect(result?.content).toContain('Text after the rule.')
    expect(result?.lineEnd).toBe(8)
  })

  it('insert-section --after writes below the whole section, not beside the quote', () => {
    const file = path.join(dir, 'setext.md')
    fs.writeFileSync(file, SETEXT)
    insertAfter(file, 'Setup', 'ADDED\n')
    expect(fs.readFileSync(file, 'utf8')).toBe(SETEXT.replace('Text after the rule.\n', 'Text after the rule.\nADDED\n'))
  })
})
