/** A Read whose delivered text arrives as a plain string (Claude Code's `tool_response.content`, Copilot CLI's view text) is judged against the file on disk like the `file.content` shape: a line changed between the read and the post hook stores nothing as shown. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getFileServedOutputs } from '../src/session.js'
import { makeHookEvent } from './helpers/hook-event.js'

let dir: string
let seq = 0
let sid: string

beforeEach(() => {
  clearModuleCaches()
  vi.stubEnv('TOKEN_GOAT_PROTECT_RECENT_READS', '0')
  invalidateConfigCache()
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plain-text-')))
  seq += 1
  sid = `plain-text-${process.pid}-${seq}`
})

afterEach(() => {
  vi.unstubAllEnvs()
  invalidateConfigCache()
  clearModuleCaches()
  fs.rmSync(dir, { recursive: true, force: true })
})

// HAND-DERIVED: 30 lines, well over the byte floor a served record needs.
const lineText = (n: number): string => `line ${n} of the notes, with enough words to give the file some weight`
const delivered = Array.from({ length: 30 }, (_, i) => lineText(i + 1)).join('\n')
const numbered = delivered.split('\n').map((line, i) => `${i + 1}\t${line}`).join('\n')

type Host = 'claude_code' | 'copilot_cli'
const HOSTS: Host[] = ['claude_code', 'copilot_cli']

// FORMAT-DERIVED: Claude Code sends the text as tool_response.content with each line behind its number and a tab (see tests/read_served_output_producer.test.ts); Copilot CLI sends the view text as a string with no line numbers (see parseReadDelivery in src/hooks_read_slice.ts).
function post(host: Host, file: string, claudeText = numbered): void {
  if (host === 'copilot_cli') {
    postReadHandler(buildEvent('post_tool_use', normalizePayload({ tool_name: 'view', tool_input: { path: file }, tool_response: delivered, session_id: sid }, 'copilot_cli')))
    return
  }
  postReadHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: sid, raw: { tool_response: { content: claudeText } } }))
}

describe.each(HOSTS)('plain delivered text, %s', (host) => {
  it('stores no served record when a line changed after the host read', () => {
    const file = path.join(dir, 'changed.md')
    fs.writeFileSync(file, delivered.replace('line 7 of', 'LINE 7 of') + '\n')
    post(host, file)
    expect(getFileServedOutputs(file)).toEqual([])
  })

  it('still stores the record when the file is what the host delivered', () => {
    const file = path.join(dir, 'same.md')
    fs.writeFileSync(file, delivered + '\n')
    post(host, file)
    expect(getFileServedOutputs(file).length).toBeGreaterThan(0)
  })
})

// HAND-DERIVED: a string with no line numbers is a note about the read, so it says nothing about the file's lines.
it('Claude Code text without line numbers is not compared with the file', () => {
  const file = path.join(dir, 'note.md')
  fs.writeFileSync(file, delivered + '\n')
  post('claude_code', file, 'ok')
  expect(getFileServedOutputs(file).length).toBeGreaterThan(0)
})
