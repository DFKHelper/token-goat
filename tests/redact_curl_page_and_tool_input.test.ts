// Fixture provenance: HAND-DERIVED. The secrets are invented; the transcript line shape is the one tests/waste.test.ts writes.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { postBashHandler } from '../src/hooks_bash_post.js'
import { invalidateConfigCache } from '../src/config.js'
import { clearModuleCaches } from '../src/reset.js'
import { costPerCall, parseTranscript } from '../src/waste.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { tempDir } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

const SECRET = 'zebra7quartzmarker'
const PAD = '<style>.filler{color:#000;}</style>\n'.repeat(700)
const PAGE = (body: string) =>
  `<!DOCTYPE html><html><head><title>T</title>${PAD}</head><body><article><p>${body}</p></article></body></html>`

function curlEvent(output: string, _shape: 'claude') {
  const command = 'curl -s https://example.com/page'
  const raw = { cwd: process.cwd(), tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: output, exitCode: 0 } }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: 'w294', raw })
}

let home = ''
const ORIG_HOME = process.env['TOKEN_GOAT_HOME']

beforeEach(() => {
  home = tempDir()
  process.env['TOKEN_GOAT_HOME'] = home
  clearModuleCaches()
  invalidateConfigCache()
})

afterEach(() => {
  if (ORIG_HOME === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = ORIG_HOME
  invalidateConfigCache()
})

describe('a curl page folded to clean text is masked', () => {
  it('a password in the page text does not print (Claude Code payload; the hook sees a host-neutral event)', async () => {
    const res = await postBashHandler(curlEvent(PAGE(`Settings: password=${SECRET} then more words`), 'claude'))
    expect(res.hookType).toBe('rewriteOutput')
    if (res.hookType !== 'rewriteOutput') throw new Error('unreachable')
    expect(res.updatedOutput).not.toContain(SECRET)
  })

  it('ordinary page text still prints', async () => {
    const res = await postBashHandler(curlEvent(PAGE('An ordinary sentence about gardens and rivers.'), 'claude'))
    expect(res.hookType).toBe('rewriteOutput')
    if (res.hookType !== 'rewriteOutput') throw new Error('unreachable')
    expect(res.updatedOutput).toContain('An ordinary sentence about gardens and rivers.')
  })
})

function summaryOf(name: string, input: Record<string, unknown>): string {
  const file = path.join(tempDir(), 't.jsonl')
  const use = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name, input }] } }
  const result = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }
  fs.writeFileSync(file, [use, result].map((line) => JSON.stringify(line)).join('\n') + '\n')
  return costPerCall(parseTranscript(file))[0]?.summary ?? ''
}

describe('the summary of a recorded tool input is masked for every kind of input', () => {
  it('a search pattern', () => {
    expect(summaryOf('Grep', { pattern: `password=${SECRET}` })).not.toContain(SECRET)
  })

  it('an input with no named field', () => {
    expect(summaryOf('Custom', { header: `password=${SECRET}` })).not.toContain(SECRET)
  })

  it('an ordinary pattern is shown as it is', () => {
    expect(summaryOf('Grep', { pattern: 'function parseConfig' })).toBe('function parseConfig')
  })
})
