/** A rewrite that would be cut at the delivery cap is either not sent, when the host would have shown the original whole, or sent with a note that names where the full current output is stored. FIXTURE PROVENANCE: HAND-DERIVED. The lines mirror `bash_rewrite_fence_spans.test.ts`: one distinguishable line per file line, sliced the way `sed -n` would, and sized from the cap constant rather than read back off the matcher. The PostToolUse payload shape is FORMAT-DERIVED from `src/hook_registry.ts::serializeOutput`. Commands name a real repo file because `bash_extractors.ts::isTempPath` exempts temp paths from the read extractors. */
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getBashOutput } from '../src/bash_output_cache.js'
import { CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES } from '../src/delivery_cap.js'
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

/** The longest slice from line 1 that still fits the cap, so a fence added to its rewrite is what tips it over. */
function lastSliceWithinCap(): { hi: number; text: string } {
  let hi = 10
  while (Buffer.byteLength(slice(1, hi + 1), 'utf-8') <= CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES) hi++
  return { hi, text: slice(1, hi) }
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

describe('a rewrite that would be cut at the delivery cap', () => {
  let savedOverride: string | undefined

  beforeEach(() => {
    clearModuleCaches()
    savedOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
  })

  afterEach(() => {
    if (savedOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedOverride
  })

  it('is not sent cut when the original would have been shown whole', async () => {
    const { hi, text } = lastSliceWithinCap()
    // The net-saving floor is zeroed so a clipped rewrite is priced as worthwhile and only the cap rule stands between it and the model. The served prefix is swept because the clip needs the rewrite to save less than the fence and note cost, which depends on the elision floor.
    const savedFloor = process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES']
    process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES'] = '0'
    const sent: string[] = []
    try {
      for (let n = 3; n <= 12; n++) {
        const sid = `clip-a-${n}`
        await postBashHandler(postEvent(`sed -n '1,${n}p' README.md`, slice(1, n), sid))
        const out = await postBashHandler(postEvent(`sed -n '1,${hi}p' README.md`, text, sid))
        if (out.hookType === 'rewriteOutput') sent.push(out.updatedOutput)
      }
    } finally {
      if (savedFloor === undefined) delete process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES']
      else process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES'] = savedFloor
    }

    expect(sent.filter((body) => body.includes('rewrite clipped')), 'a cut rewrite shipped where the whole original would have been delivered').toEqual([])
  })

  it('names the stored id of the full current output when the original is over the cap', async () => {
    const first = await postBashHandler(postEvent("sed -n '1,120p' README.md", slice(1, 120), 'clip-b'))
    expect(first.hookType).not.toBe('rewriteOutput')
    const second = slice(1, 420)

    const out = await postBashHandler(postEvent("sed -n '1,420p' README.md", second, 'clip-b'))

    expect(out.hookType).toBe('rewriteOutput')
    const body = out.hookType === 'rewriteOutput' ? out.updatedOutput : ''
    const id = [...body.matchAll(/bash-output ([0-9a-f]+) --full/g)].pop()?.[1]
    expect(id, 'the clip note names no stored id').toBeDefined()
    expect(getBashOutput(id ?? '')?.output, 'the named id does not hold the full current output').toBe(second)
    expect(body).not.toContain('the pointer above')
  })
})
