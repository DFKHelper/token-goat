import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { preReadHandler } from './helpers/delivered_pre_read.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { translateCopilotPayload } from '../src/bridges/copilot_cli.js'

// Fixture provenance: HAND-DERIVED (the Markdown body is written here from a heading list chosen for the test). The 2,000-line limit of Gemini CLI and Qwen Code is read from docs/loop-ledger.md row 77; no pre-read limit for Claude Code or Copilot CLI exists in this repo, so those two keep the list.
const tmpDirs: string[] = []
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const HEADINGS = ['Alpha part', 'Bravo part', 'Charlie part', 'Delta part', 'Echo part']

function writeDoc(lines: number, eol = '\n'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-whole-note-'))
  tmpDirs.push(dir)
  const body: string[] = ['# Guide']
  for (const h of HEADINGS) body.push('## ' + h)
  while (body.length < lines) body.push('filler line number ' + body.length + ' '.repeat(10) + 'x'.repeat(40))
  const p = path.join(dir, 'guide.md')
  fs.writeFileSync(p, body.join(eol) + eol)
  const old = new Date(Date.now() - 3_600_000)
  fs.utimesSync(p, old, old)
  return p
}

function read(p: string, harness: string, session: string): ReturnType<typeof preReadHandler> {
  const toolInput = harness === 'copilot_cli'
    ? { ...translateCopilotPayload({ event: 'preToolUse', tool_name: 'view', tool_input: { path: p } }).tool_input }
    : { file_path: p }
  return preReadHandler(makeHookEvent({ toolName: 'Read', toolInput, sessionId: session, raw: { _tg_harness: harness } }))
}

function text(out: ReturnType<typeof preReadHandler>): string {
  return out.hookType === 'pass' ? '' : JSON.stringify(out)
}

describe('an allowed whole read of a Markdown file', () => {
  it.each(['gemini', 'qwen'])('%s delivers the whole file, so the heading list gives way to one command line', (harness) => {
    for (const eol of ['\n', '\r\n']) {
      const p = writeDoc(400, eol)
      const out = text(read(p, harness, 'whole-note-' + harness + (eol === '\n' ? 'a' : 'b')))
      expect(out).toContain('token-goat section')
      expect(out).not.toContain('Bravo part')
      expect(out.length).toBeLessThan(700)
    }
  })

  it.each(['claude', 'copilot_cli'])('%s has no read limit known to the hook, so the heading list stays', (harness) => {
    const p = writeDoc(400)
    const out = text(read(p, harness, 'whole-note-keep-' + harness))
    expect(out).toContain('Bravo part')
  })

  it('a read the host cuts short (over 2,000 lines) keeps the heading list', () => {
    const p = writeDoc(2600)
    const out = text(read(p, 'gemini', 'whole-note-long'))
    expect(out).toContain('Bravo part')
  })
})
