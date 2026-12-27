/** A rewrite that would be cut at the delivery cap is declined when the host would have shown the original whole. FIXTURE PROVENANCE: HAND-DERIVED. Lines are sized from the cap constant, the PostToolUse payload shape is FORMAT-DERIVED from `src/hook_registry.ts::serializeOutput`, and every probe carries its own salt so the output cache of an earlier probe cannot collapse a later one. */
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES } from '../src/delivery_cap.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const WIDTHS = [100, 110, 120, 130, 140, 150, 160, 170, 180, 200, 230, 260]
const PREFIXES = [2, 3, 4, 5, 6]

function postEvent(command: string, output: string, sessionId: string) {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId,
    raw: { cwd: REPO, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: output, exitCode: 0 } },
  })
}

/** `k` served lines of `width` bytes, then fresh lines, padded so the whole output is exactly `total` bytes. */
function probe(salt: string, k: number, width: number, total: number): { served: string; whole: string } {
  const lineOf = (n: number, w: number): string => `${n} ${salt} `.padEnd(w, 'x')
  const served: string[] = []
  for (let n = 1; n <= k; n++) served.push(lineOf(n, width))
  const rest: string[] = []
  let bytes = Buffer.byteLength(served.join('\n'), 'utf-8')
  for (let n = k + 1; bytes + 1 + 80 < total; n++) {
    rest.push(lineOf(n, 80))
    bytes += 81
  }
  const body = [...served, ...rest].join('\n')
  const pad = total - Buffer.byteLength(body, 'utf-8') - 1
  return { served: served.join('\n'), whole: body + '\n' + 'p'.repeat(Math.max(0, pad)) }
}

async function shippedFor(tag: string, k: number, width: number, total: number): Promise<string> {
  const { served, whole } = probe(tag, k, width, total)
  const sid = `clip-w-${tag}`
  await postBashHandler(postEvent(`sed -n '1,${k}p' README.md`, served, sid))
  const out = await postBashHandler(postEvent("sed -n '1,9999p' README.md", whole, sid))
  return out.hookType === 'rewriteOutput' ? out.updatedOutput : ''
}

async function clippedShapes(prefix: string, total: number): Promise<string[]> {
  const clipped: string[] = []
  for (const width of WIDTHS) {
    for (const k of PREFIXES) {
      const body = await shippedFor(`${prefix}${width}k${k}`, k, width, total)
      if (body.includes('rewrite clipped')) clipped.push(`${width}/${k}`)
    }
  }
  return clipped
}

describe('the clipped-rewrite rule', () => {
  let savedOverride: string | undefined
  let savedFloor: string | undefined

  beforeEach(() => {
    clearModuleCaches()
    savedOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    savedFloor = process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES']
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES'] = '0'
  })

  afterEach(() => {
    if (savedOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedOverride
    if (savedFloor === undefined) delete process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES']
    else process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES'] = savedFloor
  })

  it('clips the rewrite when the original is over the cap, so the probe below reaches the clip path', async () => {
    const clipped = await clippedShapes('o', CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES + 300)
    expect(clipped.length, 'no probe shape reached the clip path').toBeGreaterThan(0)
  })

  it('ships the original, never a clipped rewrite, when the original is exactly the cap', async () => {
    const clipped = await clippedShapes('w', CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES)
    expect(clipped, 'a cut rewrite shipped where the whole original fits the cap').toEqual([])
  })
})
