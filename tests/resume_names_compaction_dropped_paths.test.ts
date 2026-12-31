/** The resume packet names the files the compaction summary left out. postCompactHandler already searched the summary for every path the manifest printed, but only booked the count in the stats ledger, so the model coming out of a compaction was never told which files the summary forgot: the packet listed the files read with no sign of which ones the summary still covered. Driven end to end: a real session is saved, the real postCompactHandler reads a summary, and the real buildResumePacket (what SessionStart(compact) injects and `token-goat resume` prints) is checked. PostCompact runs before SessionStart(compact) in Claude Code, which is what lets the second read what the first wrote. */
import { parse, sep } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { postCompactHandler } from '../src/hooks_compact.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileRead } from '../src/session.js'
import { saveSessionState } from '../src/session_store.js'

// The git diff section is the only part of the packet that reads the working tree; stubbed so the real repository's state cannot leak into the packet under test.
vi.mock('../src/git_async.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, runGitAsync: async () => ({ exitCode: 1, stdout: '', stderr: '' }) }
})

const { buildResumePacket } = await import('../src/resume.js')

// A project-shaped absolute path outside the OS temp root, which the manifest filters out as noise. Nothing reads these files: the manifest and the packet only name them.
const ROOT = `${parse(tmpdir()).root.split(sep).join('/')}tg-resume-dropped-project`
// The packet's heading for the files the summary left out; a packet with no such heading left none out.
const ALSO = '## Also not in the compaction summary'
let seq = 0

// FORMAT-DERIVED: the PostCompact hook input, as declared by the hook-input schema in Claude Code 2.1.284's bundled binary ({hook_event_name: "PostCompact", trigger: "manual"|"auto", compact_summary: string}); the same shape tests/hooks_post_compact.test.ts uses. The Codex form has no compact_summary at all (Codex CLI 0.155.0 post-compact input, cited in postCompactHandler).
function postCompact(sessionId: string, summary: string | undefined, agentId?: string): void {
  const raw: Record<string, unknown> = { session_id: sessionId, hook_event_name: 'PostCompact', trigger: 'auto' }
  if (summary !== undefined) raw['compact_summary'] = summary
  const event: HookEvent = { eventName: 'post_compact', toolName: undefined, toolInput: {}, sessionId, agentId, raw }
  postCompactHandler(event)
}

/** A saved session that read `names` once each, under a fresh id and folder so no case sees another's state. */
function sessionThatRead(names: string[]): { sid: string; paths: string[] } {
  seq += 1
  const sid = `resume-dropped-${seq}`
  const paths = names.map((n) => `${ROOT}/run-${seq}/${n}`)
  for (const p of paths) recordFileRead(p)
  saveSessionState(sid)
  return { sid, paths }
}

/** The text under a heading, up to the next section; '' when the packet has no such heading. */
function section(packet: string, heading: string): string {
  const start = packet.indexOf(heading)
  if (start === -1) return ''
  const rest = packet.slice(start + heading.length)
  const next = rest.indexOf('\n## ')
  return next === -1 ? rest : rest.slice(0, next)
}

beforeEach(() => clearModuleCaches())
afterEach(() => clearModuleCaches())

describe('resume packet after a compaction', () => {
  it('names the files the summary left out under their own heading, and not the ones it kept', async () => {
    const { sid, paths } = sessionThatRead(['kept_one.ts', 'lost_two.ts', 'lost_three.ts'])
    // HAND-DERIVED: a summary that names one of the three files and neither of the others.
    postCompact(sid, `Worked on ${paths[0]} and fixed the parser.`)

    const packet = (await buildResumePacket(sid)) ?? ''
    expect(packet).toContain(ALSO)
    const left = section(packet, ALSO)
    expect(left).toContain('lost_two.ts')
    expect(left).toContain('lost_three.ts')
    expect(left).not.toContain('kept_one.ts')
  })

  it('lists each left-out file under the heading', async () => {
    // HAND-DERIVED: ten files read once each, and a summary that names none of them.
    const names = Array.from({ length: 10 }, (_, i) => `many_${String(i).padStart(2, '0')}.ts`)
    const { sid } = sessionThatRead(names)
    postCompact(sid, 'A summary that names no file at all.')

    const left = section((await buildResumePacket(sid)) ?? '', ALSO)
    expect(names.filter((n) => left.includes(n))).toHaveLength(10)
  })

  it('drops the list when a later compaction carries no summary to check', async () => {
    const { sid } = sessionThatRead(['gone_later.ts'])
    postCompact(sid, 'nothing named')
    expect(section((await buildResumePacket(sid)) ?? '', ALSO)).toContain('gone_later.ts')

    postCompact(sid, undefined)
    const after = await buildResumePacket(sid)
    expect(after).not.toBeNull()
    expect(after ?? '').not.toContain(ALSO)
  })

  it("a subagent's compaction does not rewrite the parent's list", async () => {
    const { sid, paths } = sessionThatRead(['parent_file.ts'])
    postCompact(sid, 'nothing named')
    postCompact(sid, `the child kept ${paths[0]}`, 'child-agent-1')
    expect(section((await buildResumePacket(sid)) ?? '', ALSO)).toContain('parent_file.ts')
  })
})
