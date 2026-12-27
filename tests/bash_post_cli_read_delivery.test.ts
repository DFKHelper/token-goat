/** A `token-goat read` result books a cli read and a symbol read only when the model was shown it whole: a persisted result reached it as a 2 KB preview and a capped one stops short. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { postBashHandler } from '../src/hooks_bash_post.js'
import { exportSessionState, importSessionState } from '../src/session.js'
import { loadSessionCache } from '../src/compact.js'
import { saveSessionState } from '../src/session_store.js'
import { makeHookEvent } from './helpers/hook-event.js'

const SESSION = 'cli-read-delivery-session'

function resetSessionState(): void {
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
}

let tmpHome: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cli-read-delivery-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  resetSessionState()
})

afterEach(() => {
  resetSessionState()
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

// HAND-DERIVED: the response shapes are the three the hook distinguishes: a persisted result (persistedOutputPath), a capped one (the JSON cut flag overflow_guard writes) and a whole one.
async function post(command: string, toolResponse: unknown): Promise<void> {
  await postBashHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: SESSION, raw: { tool_name: 'Bash', tool_input: { command }, tool_response: toolResponse, cwd: tmpHome } }))
}

function cliReadsNaming(symbol: string): boolean {
  return (exportSessionState().cliReads ?? []).some((key) => key.endsWith(`::${symbol}`))
}

function symbolFiles(): number {
  saveSessionState(SESSION)
  const cache = loadSessionCache(SESSION)
  return (cache?.files ?? []).filter((f) => ((f as unknown as Record<string, unknown>)['symbols_read'] as unknown[] | undefined)?.length).length
}

describe('postBashHandler books a token-goat read only for output delivered whole', () => {
  it('books nothing for a persisted output', async () => {
    const abs = path.join(tmpHome, 'p.ts').replace(/\\/g, '/')
    const spill = path.join(tmpHome, 'spill.txt')
    fs.writeFileSync(spill, 'full body')
    await post(`token-goat read ${abs}::sym_p`, { stdout: 'preview', exitCode: 0, persistedOutputPath: spill, persistedOutputSize: 9 })
    expect(cliReadsNaming('sym_p')).toBe(false)
    expect(symbolFiles()).toBe(0)
  })

  it('books nothing for a capped output', async () => {
    const abs = path.join(tmpHome, 'c.ts').replace(/\\/g, '/')
    await post(`token-goat read ${abs}::sym_c`, { stdout: '{"truncated": true, "lines": []}', exitCode: 0 })
    expect(cliReadsNaming('sym_c')).toBe(false)
    expect(symbolFiles()).toBe(0)
  })

  it('still books both for a whole output', async () => {
    const abs = path.join(tmpHome, 'w.ts').replace(/\\/g, '/')
    await post(`token-goat read ${abs}::sym_w`, { stdout: 'function sym_w() {}', exitCode: 0 })
    expect(cliReadsNaming('sym_w')).toBe(true)
    expect(symbolFiles()).toBe(1)
  })
})
