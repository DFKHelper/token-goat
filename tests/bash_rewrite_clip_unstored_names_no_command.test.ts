// Provenance: HAND-DERIVED row arithmetic (probe below); PostToolUse payload FORMAT-DERIVED from src/hook_registry.ts::serializeOutput. A clipped rewrite names a recall command only when the full current output was stored; when the store refuses it, the note says the output was clipped and names no command.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

const _testConfigPath = tempConfigPath('tg-clip-unstored-config.toml')
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

import { CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES } from '../src/delivery_cap.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function postEvent(command: string, output: string, sessionId: string) {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId,
    raw: { cwd: REPO, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: output, exitCode: 0 } },
  })
}

function setPerOutputCap(bytes: number | null): void {
  const cfg = defaultConfig()
  if (bytes !== null) cfg.bash_compress.cache_max_bytes_per_output = bytes
  saveConfig(cfg)
  invalidateConfigCache()
}

/** Five served lines of 170 bytes, whose elided net clears the 512-byte savings floor, then fresh 80-byte lines, so the whole output is over the cap by 1000 bytes. */
function probe(): { served: string; whole: string } {
  const lineOf = (n: number, w: number): string => `${n} unstored `.padEnd(w, 'x')
  const served = [1, 2, 3, 4, 5].map((n) => lineOf(n, 170))
  const rest: string[] = []
  let bytes = Buffer.byteLength(served.join('\n'), 'utf-8')
  for (let n = 6; bytes + 81 < CLAUDE_CODE_BASH_OUTPUT_CAP_BYTES + 1000; n++) {
    rest.push(lineOf(n, 80))
    bytes += 81
  }
  return { served: served.join('\n'), whole: [...served, ...rest].join('\n') }
}

describe('a clipped rewrite whose full output was not stored', () => {
  let savedOverride: string | undefined
  let savedFloor: string | undefined

  beforeEach(() => {
    clearModuleCaches()
    savedOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    savedFloor = process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES']
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES'] = '0'
    setPerOutputCap(null)
  })

  afterEach(() => {
    if (savedOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedOverride
    if (savedFloor === undefined) delete process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES']
    else process.env['TOKEN_GOAT_BASH_MIN_NET_SAVINGS_BYTES'] = savedFloor
    try {
      fs.unlinkSync(_testConfigPath)
    } catch {
      // no file: defaults apply
    }
    invalidateConfigCache()
  })

  async function clippedBody(): Promise<string> {
    const { served, whole } = probe()
    await postBashHandler(postEvent("sed -n '1,5p' README.md", served, 'clip-unstored'))
    // Only the over-cap full copy is refused: the served lines above were stored under the default cap.
    setPerOutputCap(4096)
    const out = await postBashHandler(postEvent("sed -n '1,9999p' README.md", whole, 'clip-unstored'))
    return out?.hookType === 'rewriteOutput' ? out.updatedOutput : ''
  }

  it('says the output was clipped and names no recall command or made-up id', async () => {
    const body = await clippedBody()
    expect(body, 'the probe did not reach a clipped rewrite').toContain('rewrite clipped')
    // The elision notice inside the fence may name the earlier stored read; only the clip note after the fence is judged.
    const note = body.slice(body.lastIndexOf('\n[token-goat: rewrite clipped'))
    expect(note).toContain('rewrite clipped')
    expect(note).not.toContain('bash-output')
    expect(note).not.toContain('the-rerun-of-this-command')
    expect(body).not.toContain('the-rerun-of-this-command')
  })
})
