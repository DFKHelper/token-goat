/** A skill body a parent loaded is in the parent's conversation only: a subagent starts with an empty one, so its first load of the same skill is not refused as a reload. Fixture provenance: HAND-DERIVED from the host contract that a subagent shares the parent's session_id and differs by agent id (src/hook_registry.ts sessionStateKey); the skill file is a synthetic temp SKILL.md. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'
import { makeHookEvent } from './helpers/hook-event.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => tempConfigPath('tg-hooks-skill-subagent-key.toml') }
})
vi.mock('../src/bridges/registry.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, getHarnessName: () => 'copilot_cli' }
})

import { sessionStateKey } from '../src/hook_registry.js'
import { preSkillHandler } from '../src/hooks_skill.js'
import { setSkillOutputsDirForTesting, storeOutput } from '../src/skill_cache.js'
import { clearModuleCaches } from '../src/reset.js'

const SKILL = 'subagent-key-skill'
const SESSION = 'sess-subagent-key'
let root: string
let skillFile: string
let savedDirs: string | undefined

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-subagent-'))
  const dir = path.join(root, 'skills', 'custom')
  fs.mkdirSync(dir, { recursive: true })
  skillFile = path.join(dir, 'SKILL.md')
  fs.writeFileSync(skillFile, '---\nname: ' + SKILL + '\n---\n# Heading\nbody\n')
  setSkillOutputsDirForTesting(path.join(root, 'outputs'))
  savedDirs = process.env['COPILOT_SKILLS_DIRS']
  process.env['COPILOT_SKILLS_DIRS'] = path.join(root, 'skills')
  clearModuleCaches()
  await storeOutput(SESSION, SKILL, 'cached body', { sourcePath: skillFile })
})

afterEach(() => {
  setSkillOutputsDirForTesting(null)
  if (savedDirs === undefined) delete process.env['COPILOT_SKILLS_DIRS']
  else process.env['COPILOT_SKILLS_DIRS'] = savedDirs
  fs.rmSync(root, { recursive: true, force: true })
})

function load(agentId: string | undefined) {
  return preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: SKILL }, sessionId: SESSION, agentId }))
}

describe('preSkillHandler keys a loaded skill on the agent as well as the session', () => {
  it('refuses the parent loading it again (the old behaviour stays where no agent id is sent)', async () => {
    expect((await load(undefined)).hookType).toBe('deny')
  })

  it('does not refuse a subagent loading it for the first time', async () => {
    expect((await load('agent-one')).hookType).toBe('pass')
  })

  it('refuses that subagent loading it a second time, and leaves another subagent its first', async () => {
    expect((await load('agent-one')).hookType).toBe('pass')
    await storeOutput(sessionStateKey(makeHookEvent({ sessionId: SESSION, agentId: 'agent-one' })), SKILL, 'cached body', { sourcePath: skillFile })
    expect((await load('agent-one')).hookType).toBe('deny')
    expect((await load('agent-two')).hookType).toBe('pass')
  })
})
