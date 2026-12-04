// Provenance: HAND-DERIVED. Fixtures are synthetic repeated-line outputs; the expected `(~N tok)` figure is the estimateTokens value of the stored text the `--full` recall returns, rounded by a two-significant-figure rule written out in this file. The command text expectations are copied from the pre-change pointer lines in src (bash_runner.ts:406, hooks_bash_post.ts:377, hooks_bash_post.ts:871).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, recordStat: vi.fn(() => undefined) }
})

import { estimateTokens } from '../src/overflow_guard.js'
import { stripUnsafeSuggestions } from '../src/hint_suggestion_guard.js'
import { makeHookEvent } from './helpers/hook-event.js'

const DATA_DIR_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fullptr-data-'))
const _savedLocal = process.env['LOCALAPPDATA']
const _savedXdg = process.env['XDG_DATA_HOME']
const _savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
process.env['LOCALAPPDATA'] = DATA_DIR_TMP
process.env['XDG_DATA_HOME'] = DATA_DIR_TMP
process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
const { run } = await import('../src/bash_runner.js')
const { postBashHandler } = await import('../src/hooks_bash_post.js')
const { getBashOutput } = await import('../src/bash_output_cache.js')

/** The `(~N tok)` figure for a stored text: estimateTokens, rounded to two significant figures, thousands as `K`. */
function expectedNote(stored: string): string {
  const n = estimateTokens(stored)
  if (n < 100) return ` (~${n} tok)`
  const magnitude = 10 ** (Math.floor(Math.log10(n)) - 1)
  const rounded = Math.round(n / magnitude) * magnitude
  return rounded >= 1000 ? ` (~${rounded / 1000}K tok)` : ` (~${rounded} tok)`
}

/** Pointer line of the form `bash-output <id> --full (~N tok)`, command part and size note split apart. */
const POINTER = /bash-output (\S+) --full( \(~[0-9.]+K? tok\))/

afterAll(() => {
  if (_savedLocal === undefined) delete process.env['LOCALAPPDATA']
  else process.env['LOCALAPPDATA'] = _savedLocal
  if (_savedXdg === undefined) delete process.env['XDG_DATA_HOME']
  else process.env['XDG_DATA_HOME'] = _savedXdg
  if (_savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = _savedHarness
  try {
    fs.rmSync(DATA_DIR_TMP, { recursive: true, force: true })
  } catch {
    // temp dir, reclaimed by the OS
  }
})

describe('bash-output --full pointer carries the size of what --full returns', () => {
  it('bash_runner pipeline pointer names the token estimate of the stored full output', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fullptr-run-'))
    const script = path.join(dir, 'dup.js')
    fs.writeFileSync(script, "for (let i = 0; i < 60; i++) console.log('compiling...')\nconsole.log('done')\n")
    let out = ''
    await run(`"${process.execPath}" "${script}"`, { filterName: 'generic', writeStdout: (x) => (out += x) })
    const match = POINTER.exec(out)
    expect(match, 'the pointer must carry the size note after the command').not.toBeNull()
    const stored = getBashOutput(match![1] as string)!.output
    expect(match![2], 'the size note must equal the estimator figure for the stored full output').toBe(expectedNote(stored))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('compound-command pointer names the token estimate of the raw output it stores', async () => {
    const dup = 'this is a repeated noisy progress line that dedupes away\n'.repeat(3000)
    const event = makeHookEvent({
      eventName: 'post_tool_use',
      toolName: 'Bash',
      toolInput: { command: 'grep pattern app.log | sort' },
      sessionId: 'fullptr-compound-session',
      agentId: undefined,
      raw: { tool_name: 'Bash', tool_input: { command: 'grep pattern app.log | sort' }, tool_response: dup },
    })
    const result = await postBashHandler(event)
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') return
    const match = POINTER.exec(result.updatedOutput)
    expect(match, 'the compound pointer must carry the size note after the command').not.toBeNull()
    expect(match![2], 'the size note must equal the estimator figure for the raw output').toBe(expectedNote(dup))
  })

  it('the size note leaves the printed command byte-identical and survives stripUnsafeSuggestions', () => {
    const line = '[token-goat] full output: bash-output abc123def456 --full (~1.2K tok)'
    const stripped = stripUnsafeSuggestions(line)
    expect(stripped, 'the command portion must survive the suggestion guard').toContain('bash-output abc123def456 --full')
    expect(stripped, 'the size note must survive the suggestion guard').toBe(line)
  })
})
