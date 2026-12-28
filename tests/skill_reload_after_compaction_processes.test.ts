/** A skill loaded before a compaction is gone from the conversation, so its first reload goes through and the second in the same stretch is refused. Each step runs as its own hook process on the built bundle, so the compaction mark has to survive through the saved session. Provenance: HAND-DERIVED Claude Code payloads (tool_name, tool_input.skill, tool_response.output, session_id, cwd). */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { runBundle, tgIsolatedEnv } from './helpers/bundle.js'

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-skill-reload-')))
const proj = join(home, 'proj')
mkdirSync(proj, { recursive: true })
const env = tgIsolatedEnv(home, { TOKEN_GOAT_HOME: home })
afterAll(() => rmSync(home, { recursive: true, force: true }))

const SESSION = 'skill-reload-processes'
const SKILL = 'flux-reactor-notes'
const REFUSED = 'was already loaded this session'
const envelope = { session_id: SESSION, cwd: proj, transcript_path: join(home, 'transcript.jsonl') }

function hook(event: string, payload: Record<string, unknown>): string {
  const input = JSON.stringify({ ...envelope, ...payload })
  const res = runBundle(['hook', event], { cwd: proj, env, input, timeout: 60_000 })
  expect(res.status, res.stderr).toBe(0)
  return res.stdout
}

const skillCall = { tool_name: 'Skill', tool_input: { skill: SKILL } }
const load = () => hook('pre_tool_use', skillCall)
const store = () => hook('post_tool_use', { ...skillCall, tool_response: { output: 'Reactor notes: keep the flux capacitor cold.\n' + 'x'.repeat(400) } })
const compact = () => hook('pre_compact', { trigger: 'manual' })

describe('skill reload after a compaction, one hook process per step', () => {
  it('lets the first reload through and refuses the second', () => {
    expect(load()).not.toContain(REFUSED)
    store()
    expect(load(), 'a reload with no compaction in between').toContain(REFUSED)
    compact()
    expect(load(), 'the first reload after the compaction').not.toContain(REFUSED)
    store()
    expect(load(), 'the second reload in the same stretch').toContain(REFUSED)
  })
})
