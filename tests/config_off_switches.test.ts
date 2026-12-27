// Rows for the config switches that used to be read by nothing: each one runs the real hook handler with the switch on and off. The environment variable form is used so no config file is involved. HAND-DERIVED: the expected on/off behavior comes from each key's name and the feature it governs, not from the handler's code.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { invalidateConfigCache } from '../src/config.js'
import { postSkillHandler, preSkillHandler } from '../src/hooks_skill.js'
import { subagentStartHandler } from '../src/hooks_agent_spawn.js'
import { getAllCachedSkills, setSkillOutputsDirForTesting, setSkillsSourceDirForTesting } from '../src/skill_cache.js'
import { makeHookEvent } from './helpers/hook-event.js'

const ENV_KEYS = ['TOKEN_GOAT_SKILL_PRESERVATION', 'TOKEN_GOAT_PRE_SKILL', 'TOKEN_GOAT_SESSION_BRIEF'] as const
let root: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-off-switches-'))
  fs.mkdirSync(path.join(root, 'cache'))
  fs.mkdirSync(path.join(root, 'src'))
  setSkillOutputsDirForTesting(path.join(root, 'cache'))
  setSkillsSourceDirForTesting(path.join(root, 'src'))
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  invalidateConfigCache()
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  invalidateConfigCache()
  setSkillOutputsDirForTesting(null)
  setSkillsSourceDirForTesting(null)
  fs.rmSync(root, { recursive: true, force: true })
})

function loadEvent(skill: string, body: string, session: string) {
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Skill', toolInput: { skill }, sessionId: session, raw: { tool_response: body } })
}

describe('skill_preservation.enabled', () => {
  it('stores the loaded skill body by default', async () => {
    await postSkillHandler(loadEvent('ollama', 'Body for ollama.', 'sess-on'))
    expect((await getAllCachedSkills()).map((s) => s.name)).toEqual(['ollama'])
  })

  it('stores no skill text when switched off', async () => {
    process.env['TOKEN_GOAT_SKILL_PRESERVATION'] = '0'
    invalidateConfigCache()
    const out = await postSkillHandler(loadEvent('ollama', 'Body for ollama.', 'sess-off'))
    expect(out.hookType).toBe('pass')
    expect(await getAllCachedSkills()).toEqual([])
  })
})

describe('skill_preservation.pre_skill_enabled', () => {
  async function bigSkillDeny(name: string, session: string) {
    const dir = path.join(root, 'src', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `Compact summary.\n<!-- COMPACT_END -->\n${'x'.repeat(7000)}`, 'utf-8')
    return preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: name }, sessionId: session }))
  }

  it('denies the first load of an oversized skill by default', async () => {
    expect((await bigSkillDeny('big-on', 'sess-pre-on')).hookType).toBe('deny')
  })

  it('lets that load through when switched off', async () => {
    process.env['TOKEN_GOAT_PRE_SKILL'] = '0'
    invalidateConfigCache()
    expect((await bigSkillDeny('big-off', 'sess-pre-off')).hookType).toBe('pass')
  })
})

describe('session_brief.enabled', () => {
  const startEvent = () => makeHookEvent({ eventName: 'subagent_start', sessionId: 'sess-brief', raw: { cwd: root } })

  it('hands a starting subagent the session briefing by default', () => {
    const out = subagentStartHandler(startEvent())
    expect(out.hookType).toBe('context')
    expect(JSON.stringify(out)).toContain('Session briefing')
  })

  it('hands it nothing when switched off', () => {
    process.env['TOKEN_GOAT_SESSION_BRIEF'] = '0'
    invalidateConfigCache()
    expect(subagentStartHandler(startEvent()).hookType).toBe('pass')
  })
})
