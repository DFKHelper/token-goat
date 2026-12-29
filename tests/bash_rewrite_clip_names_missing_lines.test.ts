/** A rewrite cut at the delivery cap counts the lines it dropped and names a command for those lines alone. FIXTURE PROVENANCE: HAND-DERIVED. One distinguishable line per file line, as in `bash_rewrite_clip_booking.test.ts`; the expected range is computed here from the rows the body shows plus the 120 lines the served notice stands for, never read back from the producer's own count. */
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getBashOutput } from '../src/bash_output_cache.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function fileLine(n: number): string {
  return `line ${n}: ${'x'.repeat(60)}`
}

function slice(lo: number, hi: number): string {
  const out: string[] = []
  for (let n = lo; n <= hi; n++) out.push(fileLine(n))
  return out.join('\n')
}

function postEvent(command: string, output: string, sessionId: string) {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId,
    raw: { cwd: REPO, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: output, exitCode: 0 } },
  })
}

describe('the note on a rewrite cut at the delivery cap', () => {
  let savedOverride: string | undefined
  let savedCap: string | undefined

  beforeEach(() => {
    clearModuleCaches()
    savedOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    savedCap = process.env['BASH_MAX_OUTPUT_LENGTH']
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    delete process.env['BASH_MAX_OUTPUT_LENGTH']
  })

  afterEach(() => {
    if (savedOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedOverride
    if (savedCap === undefined) delete process.env['BASH_MAX_OUTPUT_LENGTH']
    else process.env['BASH_MAX_OUTPUT_LENGTH'] = savedCap
  })

  it('counts the cut lines and names a command that returns exactly them', async () => {
    await postBashHandler(postEvent("sed -n '1,120p' README.md", slice(1, 120), 'clip-lines'))
    const whole = slice(1, 900)

    const out = await postBashHandler(postEvent("sed -n '1,900p' README.md", whole, 'clip-lines'))

    expect(out.hookType).toBe('rewriteOutput')
    const body = out.hookType === 'rewriteOutput' ? out.updatedOutput : ''
    const shown = [...body.matchAll(/^line (\d+): x{60}$/gm)].length
    const from = 120 + shown + 1
    const m = /(\d+) lines \((\d+)-(\d+)\) of the output are not shown; recall just those with `token-goat bash-output ([0-9a-f]+) --lines (\d+)-(\d+)`/.exec(body)
    expect(m, 'the clip note does not name the lines it cut').not.toBeNull()
    expect([m?.[2], m?.[3], m?.[5], m?.[6]]).toEqual([String(from), '900', String(from), '900'])
    expect(Number(m?.[1])).toBe(900 - from + 1)
    expect(body).toContain('--full')
    const stored = getBashOutput(m?.[4] ?? '')?.output.split('\n') ?? []
    expect(stored.slice(from - 1, 900)).toEqual(whole.split('\n').slice(from - 1))
  })

  it('names the whole output only when the cut lines cannot be counted', async () => {
    const out = await postBashHandler(postEvent('cat README.md', slice(1, 900), 'clip-nolines'))
    const body = out.hookType === 'rewriteOutput' ? out.updatedOutput : ''
    expect(body).not.toContain('of the output are not shown')
  })
})
