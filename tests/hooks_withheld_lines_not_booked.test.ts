// A whole read that came back folded, as a heading tree, or cut at the host's cap must not leave the model refused the lines it was never shown. Driven through relayInProcess, pre then post, in the shipped order. Fixture provenance: HAND-DERIVED. The documents and sources are synthetic text written for this test; the `N\tline` rendering is written from the shape READ_NUMBERED_ROW_RE accepts (as tests/hooks_read_markdown_outline.test.ts does), and the Bash payload keys are the ones tests/bash_failed_range_read_not_served.test.ts uses.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { relayInProcess } from '../src/relay.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

const DENIED = /"permissionDecision":\s*"deny"|"decision":\s*"block"/i

let project: string
let seq = 0
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of ['TOKEN_GOAT_HARNESS_OVERRIDE', 'CLAUDE_CODE_SESSION_ID']) savedEnv[key] = process.env[key]
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
  project = mkdtempSync(nonTempPrefix('tg-withheld-'))
})

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(project, { recursive: true, force: true })
})

function newSessionId(): string {
  seq += 1
  return `withheld-${seq}-${Math.random().toString(36).slice(2, 10)}`
}

function numbered(body: string): string {
  return body
    .split('\n')
    .map((l, i) => `${String(i + 1).padStart(6, ' ')}\t${l}`)
    .join('\n')
}



function bigMarkdown(): string {
  const sections = Array.from({ length: 30 }, (_, i) => `## Section${i}\n\n${Array.from({ length: 8 }, (_, j) => `Paragraph ${j} of section ${i} pads the body well past the byte floor the outline needs, harmless prose.`).join('\n')}\n`).join('\n')
  return `Project Overview\nThis document explains the layout of the repository and the review process every change goes through before it lands in the tree.\n\n${sections}`
}

function bigSource(): string {
  const lines: string[] = ['import * as fs from "node:fs"', '']
  for (let f = 0; f < 12; f++) {
    lines.push(`export function fn${f}(n: number): number {`)
    for (let i = 0; i < 30; i++) lines.push(`  const local${f}_${i} = n + ${i} // body line ${i} of function ${f}`)
    lines.push('  return n', '}', '')
  }
  return lines.join('\n')
}

interface Round {
  pre: string
  post: string
}

/** One Read round trip through both hooks; returns what each emitted. */
async function readRound(sid: string, file: string, input: Record<string, unknown>, delivered: string): Promise<Round> {
  seq += 1
  const base = { session_id: sid, cwd: project, permission_mode: 'default', tool_name: 'Read', tool_input: { file_path: file, ...input }, tool_use_id: `toolu_w_${seq}` }
  const pre = await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse' })
  const post = await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_response: delivered })
  return { pre, post }
}

async function bashRound(sid: string, command: string, stdout: string): Promise<Round> {
  seq += 1
  const base = { session_id: sid, cwd: project, permission_mode: 'default', tool_name: 'Bash', tool_input: { command }, tool_use_id: `toolu_wb_${seq}` }
  const pre = await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse' })
  const post = await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_response: { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false, exit_code: 0 } })
  return { pre, post }
}

describe('a Markdown whole read answered with its heading tree', () => {
  it('lets a ranged Read of the withheld lines run (Claude Code shape)', async () => {
    const sid = newSessionId()
    const body = bigMarkdown()
    const file = join(project, 'doc.md')
    writeFileSync(file, body)
    const first = await readRound(sid, file, {}, numbered(body))
    expect(first.post).toContain('Partial view')
    const ranged = await readRound(sid, file, { offset: 120, limit: 60 }, numbered(body.split('\n').slice(119, 179).join('\n')))
    expect(ranged.pre).not.toMatch(DENIED)
  })

  it('lets a ranged view of the withheld lines run (Copilot CLI shape)', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    const sid = newSessionId()
    const body = bigMarkdown()
    const file = join(project, 'doc_copilot.md')
    writeFileSync(file, body)
    const first = await readRound(sid, file, {}, body)
    expect(first.post).toContain('Partial view')
    const ranged = await readRound(sid, file, { view_range: [120, 179] }, body.split('\n').slice(119, 179).join('\n'))
    expect(ranged.pre).not.toMatch(DENIED)
  })

  it('still refuses a second whole read of an unfolded file', async () => {
    const sid = newSessionId()
    const body = 'one\ntwo\nthree\n'.repeat(40)
    const file = join(project, 'small.txt')
    writeFileSync(file, body)
    await readRound(sid, file, {}, numbered(body))
    const again = await readRound(sid, file, {}, numbered(body))
    expect(again.pre).toMatch(DENIED)
  })
})

describe('a source file whole read answered with its skeleton', () => {
  it('lets a ranged Read of the withheld lines run after four newer files', async () => {
    const sid = newSessionId()
    const body = bigSource()
    const file = join(project, 'big.ts')
    writeFileSync(file, body)
    const first = await readRound(sid, file, {}, numbered(body))
    expect(first.post).toMatch(/folded|Partial view/)
    for (let i = 0; i < 4; i++) {
      const other = join(project, `other${i}.ts`)
      writeFileSync(other, `export const x${i} = ${i}\n`)
      await readRound(sid, other, {}, numbered(`export const x${i} = ${i}\n`))
    }
    const ranged = await readRound(sid, file, { offset: 100, limit: 20 }, numbered(body.split('\n').slice(99, 119).join('\n')))
    expect(ranged.pre).not.toMatch(DENIED)
  })
})

describe('a whole read cut at the host cap', () => {
  it('lets a ranged Read past the shown head run, and refuses one inside it', async () => {
    const sid = newSessionId()
    const body = bigSource()
    const file = join(project, 'cut.ts')
    writeFileSync(file, body)
    const head = body.split('\n').slice(0, 60).join('\n')
    await readRound(sid, file, {}, numbered(head) + '\n[Truncated: PARTIAL view, output exceeded the host cap]')
    const past = await readRound(sid, file, { offset: 200, limit: 20 }, numbered(body.split('\n').slice(199, 219).join('\n')))
    expect(past.pre).not.toMatch(DENIED)
    const inside = await readRound(sid, file, { offset: 5, limit: 20 }, numbered(body.split('\n').slice(4, 24).join('\n')))
    expect(inside.pre).toMatch(DENIED)
  })
})

describe('a shell dump that withheld lines', () => {
  it('cat of a large source file answered with its skeleton leaves a ranged Read of the withheld lines running', async () => {
    const sid = newSessionId()
    const body = bigSource()
    const file = join(project, 'catted.ts')
    writeFileSync(file, body)
    const first = await bashRound(sid, 'cat catted.ts', body)
    expect(first.post).toMatch(/Partial view|folded/)
    const ranged = await readRound(sid, file, { offset: 100, limit: 20 }, numbered(body.split('\n').slice(99, 119).join('\n')))
    expect(ranged.pre).not.toMatch(DENIED)
  })

  it('Get-Content -TotalCount 300 does not book lines past the count as read', async () => {
    const sid = newSessionId()
    const body = bigSource()
    const file = join(project, 'dump.ts')
    mkdirSync(project, { recursive: true })
    writeFileSync(file, body)
    await bashRound(sid, 'Get-Content dump.ts -TotalCount 300', body.split('\n').slice(0, 300).join('\n') + '\n')
    const ranged = await readRound(sid, file, { offset: 330, limit: 20 }, numbered(body.split('\n').slice(329, 349).join('\n')))
    expect(ranged.pre).not.toMatch(DENIED)
  })
})
