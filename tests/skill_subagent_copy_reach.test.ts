/** A subagent's loaded skill copy stays reachable: its refused second load names a command that prints that copy, the parent's own loads are neither refused nor lost, and two subagents never share a key. Fixture provenance: HAND-DERIVED from the host contract that a subagent shares the parent's session_id and differs by agent id (src/hook_registry.ts sessionStateKey); skill files are synthetic temp SKILL.md files. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => tempConfigPath('tg-skill-subagent-reach.toml') }
})
vi.mock('../src/bridges/registry.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, getHarnessName: () => 'copilot_cli' }
})

import { run } from '../src/cli.js'
import { sessionStateKey } from '../src/hook_registry.js'
import { preSkillHandler } from '../src/hooks_skill.js'
import { hasSessionOutput, listSkills, setSkillOutputsDirForTesting, storeOutput } from '../src/skill_cache.js'
import { clearModuleCaches } from '../src/reset.js'

const SKILL = 'subagent-reach-skill'
const SESSION = 'sess-subagent-reach-0001'
let root: string
let copyA: string
let copyB: string
let savedSession: string | undefined
let stdout: string[]
let writeSpy: WriteSpy

function skillFile(name: string, text: string): string {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'SKILL.md')
  fs.writeFileSync(file, text)
  return file
}

const keyOf = (agentId: string | undefined): string => sessionStateKey(makeHookEvent({ sessionId: SESSION, agentId }))

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-reach-'))
  copyA = skillFile('a', '---\nname: ' + SKILL + '\n---\n# Heading\nSUBAGENT-COPY\n')
  copyB = skillFile('b', '---\nname: ' + SKILL + '\n---\n# Heading\nOTHER-PROJECT-COPY\n')
  setSkillOutputsDirForTesting(path.join(root, 'outputs'))
  savedSession = process.env['CLAUDE_CODE_SESSION_ID']
  process.env['CLAUDE_CODE_SESSION_ID'] = SESSION
  clearModuleCaches()
  stdout = []
  writeSpy = spyOnWrite(process.stdout, stdout)
})

afterEach(() => {
  writeSpy.mockRestore()
  setSkillOutputsDirForTesting(null)
  if (savedSession === undefined) delete process.env['CLAUDE_CODE_SESSION_ID']
  else process.env['CLAUDE_CODE_SESSION_ID'] = savedSession
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a subagent skill copy', () => {
  it('(a) the command named in its refused second load prints that copy, not a newer copy of another project', async () => {
    await storeOutput(keyOf('agent-one'), SKILL, 'SUBAGENT-COPY', { sourcePath: copyA })
    await storeOutput('sess-other-project-0002', SKILL, 'OTHER-PROJECT-COPY', { sourcePath: copyB })
    const denied = await preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: SKILL }, sessionId: SESSION, agentId: 'agent-one' }))
    expect(denied.hookType).toBe('deny')
    const reason = JSON.stringify(denied)
    const printed = /token-goat skill-body ("[^"]+")(?! --)/.exec(reason.replace(/\\"/g, '"'))
    expect(printed).not.toBeNull()
    await run(['node', 'token-goat', 'skill-body', JSON.parse(printed![1]!) as string])
    const text = stdout.join('')
    expect(text).toContain('SUBAGENT-COPY')
    expect(text).not.toContain('OTHER-PROJECT-COPY')
  })

  it('(b) the parent first load after a subagent loaded the same skill is not refused', async () => {
    await storeOutput(keyOf('agent-one'), SKILL, 'SUBAGENT-COPY', { sourcePath: copyA })
    const out = await preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: SKILL }, sessionId: SESSION }))
    expect(out.hookType).toBe('pass')
  })

  it('(c) two subagents of one session keep separate keys even for a short session id', async () => {
    await storeOutput(keyOf('agent-one'), SKILL, 'SUBAGENT-COPY', { sourcePath: copyA })
    expect(await hasSessionOutput(keyOf('agent-one'), SKILL)).toBe(true)
    expect(await hasSessionOutput(keyOf('agent-two'), SKILL)).toBe(false)
    expect(await hasSessionOutput(keyOf(undefined), SKILL)).toBe(false)
  })

  it('(d) the parent listing keeps its own entries beside a subagent entry', async () => {
    await storeOutput(SESSION, SKILL, 'PARENT-COPY', { sourcePath: copyB })
    await storeOutput(keyOf('agent-one'), 'other-subagent-skill', 'SUBAGENT-COPY', { sourcePath: copyA })
    const names = (await listSkills(SESSION)).map((s) => s.name)
    expect(names).toContain(SKILL)
  })
})
