/** Output Codex already cut before the hook saw it is booked like a persisted result: the model got a cut copy, so no read, range or served-output record is made from it. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { getFileLineRanges } from '../src/session.js'
import { makeHookEvent } from './helpers/hook-event.js'

// Provenance: FORMAT-DERIVED from the Codex truncation text reported in the Q3 report (report_404_Q3.md): a header `Warning: truncated output (original token count: N)` and a middle marker. The q3_*.rs copies hold neither string, so the wording is UNVERIFIED against a shipped Codex build.
const HEADER = 'Warning: truncated output (original token count: 12345)'
const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SESSION_ID = 'codex-truncated-session'

function row(n: number): string {
  return `line ${n}: ${'x'.repeat(60)}`
}

function rows(lo: number, hi: number): string {
  const out: string[] = []
  for (let n = lo; n <= hi; n++) out.push(row(n))
  return out.join('\n')
}

function preEvent(command: string) {
  return makeHookEvent({ toolName: 'Bash', toolInput: { command }, sessionId: SESSION_ID, raw: { cwd: REPO, tool_name: 'Bash', tool_input: { command } } })
}

function postEvent(command: string, output: string) {
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: SESSION_ID, raw: { cwd: REPO, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: output, exitCode: 0 } } })
}

const LICENSE = path.join(REPO, 'LICENSE')
let fakeHome: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  clearModuleCaches()
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-trunc-'))
  for (const key of ['HOME', 'USERPROFILE']) saved[key] = process.env[key]
  process.env['HOME'] = fakeHome
  process.env['USERPROFILE'] = fakeHome
})

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(fakeHome, { recursive: true, force: true })
})

describe('output Codex already cut is not booked as delivered whole', () => {
  it('takes back the line range of a sed -n print that starts with the header', async () => {
    preBashHandler(preEvent("sed -n '180,260p' LICENSE"))
    await postBashHandler(postEvent("sed -n '180,260p' LICENSE", `${HEADER}\n${rows(180, 200)}\n…4000 tokens truncated…\n${rows(250, 260)}`))
    expect(getFileLineRanges(LICENSE)).toEqual([])
  })

  it('ships a later overlapping command in full when the earlier gh api answer was cut', async () => {
    const answer = `${HEADER}\n${rows(1, 200)}\n…4000 tokens truncated…\n${rows(300, 400)}`
    await postBashHandler(postEvent('gh api repos/o/r/issues', answer))
    const out = await postBashHandler(postEvent('gh api repos/o/r/pulls', rows(100, 160)))
    expect(out.hookType).not.toBe('rewriteOutput')
  })

  it('still withholds against an earlier gh api answer delivered whole', async () => {
    // Control: the same pair without the header, so a pass above is the header's doing.
    await postBashHandler(postEvent('gh api repos/o/r/issues', `${rows(1, 200)}\n${rows(300, 400)}`))
    const out = await postBashHandler(postEvent('gh api repos/o/r/pulls', rows(100, 160)))
    expect(out.hookType).toBe('rewriteOutput')
  })

  it('keeps the range of a print whose middle merely holds the same words', async () => {
    // Control: the words sit mid-output, as in a source file that quotes them, so only an anchored header counts.
    preBashHandler(preEvent("sed -n '180,260p' LICENSE"))
    await postBashHandler(postEvent("sed -n '180,260p' LICENSE", `${rows(180, 200)}\n${HEADER}\n…4000 tokens truncated…\n${rows(201, 260)}`))
    expect(getFileLineRanges(LICENSE)).toEqual([[180, 260]])
  })
})
