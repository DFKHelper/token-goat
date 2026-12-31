/** The off switch for Bash output compression (`bash_compress.enabled` and `TOKEN_GOAT_BASH_COMPRESS`) is obeyed by the post hook on every host, whichever spelling of false the user chose; a secret in the output is still masked and the setting on still shortens. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { compressionOptedOut } from '../src/bash_extractors.js'
import { invalidateConfigCache } from '../src/config.js'
import { configPath } from '../src/constants.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const PARTIAL_VIEW = 'Partial view: this '
const DOC_REL = 'big.md'
// FORMAT-DERIVED: the command and 9000-character body tests/large_output_hint_survives_scrub.test.ts feeds the built bundle to draw the large-output advice; over the 8192-byte floor, from a command with no filter of its own.
const BIG_BODY = 'y'.repeat(9000)
const BIG_CMD = 'curl http://example.com/api && echo done'
const SECRET_LINE = 'token = "' + 'AKIA' + 'IOSFODNN7EXAMPLE' + '"'

type Host = 'claudecode' | 'copilot_cli'
const HOSTS: Host[] = ['claudecode', 'copilot_cli']

let TMP = ''
let DOC = ''
let seq = 0

beforeAll(() => {
  TMP = mkdtempSync(nonTempPrefix('tg-compress-off-'))
  DOC = readFileSync(path.join(REPO, 'CLAUDE.arch.md'), 'utf-8')
  writeFileSync(path.join(TMP, DOC_REL), DOC, 'utf-8')
})

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  clearModuleCaches()
  invalidateConfigCache()
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(configPath(), { force: true })
  invalidateConfigCache()
})

function newSession(): string {
  seq += 1
  return `s-compress-off-${process.pid}-${seq}-${Math.random().toString(36).slice(2)}`
}

function postEvent(host: Host, session: string, command: string, output: string, extraRaw: Record<string, unknown> = {}) {
  // CAPTURE-SHAPED: the Claude Code envelope is recorded in tests/hooks_real_harness_payload_shape.test.ts; FORMAT-DERIVED for Copilot CLI, whose bridge hands the post hook a string result under `_tg_harness`, as tests/bash_real_outcome_booking.test.ts feeds it.
  const response: unknown = host === 'copilot_cli' ? output : { stdout: output, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId: session,
    raw: { cwd: TMP, tool_name: 'Bash', tool_input: { command }, tool_response: response, ...extraRaw, ...(host === 'copilot_cli' ? { _tg_harness: 'copilot_cli' } : {}) },
  })
}

/** What the model reads: the rewrite when one was emitted, the context note when only that was, else the untouched output. */
async function modelSees(host: Host, session: string, command: string, output: string, extraRaw: Record<string, unknown> = {}): Promise<{ body: string; context: string }> {
  const out = await postBashHandler(postEvent(host, session, command, output, extraRaw))
  return {
    body: out.hookType === 'rewriteOutput' ? out.updatedOutput : output,
    context: out.hookType === 'context' ? out.context : '',
  }
}

function switchOffBy(how: 'config' | 'env-false' | 'env-0' | 'env-off'): void {
  if (how === 'config') {
    mkdirSync(path.dirname(configPath()), { recursive: true })
    writeFileSync(configPath(), '[bash_compress]\nenabled = false\n', 'utf-8')
  } else {
    vi.stubEnv('TOKEN_GOAT_BASH_COMPRESS', how === 'env-false' ? 'false' : how === 'env-0' ? '0' : 'off')
  }
  invalidateConfigCache()
}

describe('compressionOptedOut', () => {
  it('answers true for every way of switching compression off, false when nothing does', () => {
    expect(compressionOptedOut('cat a.md')).toBe(false)
    for (const how of ['config', 'env-false', 'env-0', 'env-off'] as const) {
      switchOffBy(how)
      expect(compressionOptedOut('cat a.md'), how).toBe(true)
      vi.unstubAllEnvs()
      rmSync(configPath(), { force: true })
      invalidateConfigCache()
    }
  })
})

for (const host of HOSTS) {
  describe(`post hook on ${host}`, () => {
    it('shortens a first print of a big document and a large output while the setting is on', async () => {
      const session = newSession()
      expect((await modelSees(host, session, `cat ${DOC_REL}`, DOC)).body).toContain(PARTIAL_VIEW)
      expect((await modelSees(host, newSession(), BIG_CMD, BIG_BODY)).context).toContain('uncompressed')
    })

    for (const how of ['config', 'env-false', 'env-0', 'env-off'] as const) {
      it(`passes a big document, its repeat and a large output unchanged with the switch off by ${how}`, async () => {
        switchOffBy(how)
        const session = newSession()
        const first = await modelSees(host, session, `cat ${DOC_REL}`, DOC)
        expect(first.body).toBe(DOC)
        const repeat = await modelSees(host, session, `cat ${DOC_REL}`, DOC)
        expect(repeat.body).toBe(DOC)
        const big = await modelSees(host, newSession(), BIG_CMD, BIG_BODY)
        expect(big.context).not.toContain('compress')
        expect(big.body).toBe(BIG_BODY)
      })
    }

    it('still masks a secret in the output with the switch off', async () => {
      switchOffBy('config')
      const seen = await modelSees(host, newSession(), './mytool --show', SECRET_LINE + '\n', { tool_target_is_remote: true })
      expect(seen.body).not.toContain('IOSFODNN7EXAMPLE')
    })
  })
}
