/** A first-load refusal on Copilot CLI points at `skill-body <name>`, which prints the home folder's skill first. When the refused file is a project skill and the home folder holds a different skill of the same name, that command prints another skill, so the load passes. Fixture provenance: HAND-DERIVED from the resolution order in src/skill_cache.ts::getSkillFilePath (installed skill folder, then Copilot roots); the skill files are synthetic temp SKILL.md files, the session ids are made up. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'
import { makeHookEvent } from './helpers/hook-event.js'

const host = vi.hoisted(() => ({ name: 'copilot_cli' }))

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => tempConfigPath('tg-skill-refusal-names-file.toml') }
})
vi.mock('../src/bridges/registry.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, getHarnessName: () => host.name }
})
vi.mock('../src/git_async.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, runGitAsync: async () => ({ unfinished: false, exitCode: 1, stdout: '', stderr: '' }) }
})

import { clearModuleCaches } from '../src/reset.js'
import { SESSIONS_SUBDIR } from '../src/session_store.js'
import { storeBlob } from '../src/disk_cache.js'
import { preSkillHandler } from '../src/hooks_skill.js'
import { setSkillOutputsDirForTesting, setSkillsSourceDirForTesting } from '../src/skill_cache.js'

const SESSION = 'sess-refusal-names-file'
let root: string
let savedDirs: string | undefined

function body(name: string, tag: string): string {
  const head = ['---', 'name: ' + name, '---', '# Title', '', '## Checklist', '- Step ' + tag, ''].join('\n')
  return head + '<!-- COMPACT_END -->\n\n## Details\n' + 'filler line of text that pads the body\n'.repeat(220)
}

function writeSkill(base: string, name: string, text: string): string {
  const dir = path.join(root, base, name)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'SKILL.md')
  fs.writeFileSync(file, text)
  return file
}

const load = (name: string) => preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: name }, sessionId: SESSION }))

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-names-file-'))
  clearModuleCaches()
  setSkillOutputsDirForTesting(path.join(root, 'outputs'))
  setSkillsSourceDirForTesting(path.join(root, 'home-skills'))
  savedDirs = process.env['COPILOT_SKILLS_DIRS']
  process.env['COPILOT_SKILLS_DIRS'] = path.join(root, 'project-skills')
  host.name = 'copilot_cli'
  expect(storeBlob(SESSIONS_SUBDIR, SESSION, { files: [], bashOutputs: [] })).toBe(true)
})

afterEach(() => {
  setSkillOutputsDirForTesting(null)
  setSkillsSourceDirForTesting(null)
  if (savedDirs === undefined) delete process.env['COPILOT_SKILLS_DIRS']
  else process.env['COPILOT_SKILLS_DIRS'] = savedDirs
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a first-load refusal names the file the loaded skill came from', () => {
  it('lets a project skill load when the home folder holds a different skill of the same name', async () => {
    writeSkill('project-skills', 'dup-skill', body('dup-skill', 'project'))
    writeSkill('home-skills', 'dup-skill', body('dup-skill', 'home'))
    expect((await load('dup-skill')).hookType).toBe('pass')
  })

  it('still refuses a project skill with no home skill of that name', async () => {
    writeSkill('project-skills', 'solo-skill', body('solo-skill', 'project'))
    expect((await load('solo-skill')).hookType).toBe('deny')
  })

  it('still refuses when the home skill is a byte-for-byte copy of the project skill', async () => {
    const text = body('twin-skill', 'same')
    writeSkill('project-skills', 'twin-skill', text)
    writeSkill('home-skills', 'twin-skill', text)
    expect((await load('twin-skill')).hookType).toBe('deny')
  })

  it('still refuses on Claude Code, whose refused file is the installed one', async () => {
    host.name = 'claude_code'
    writeSkill('home-skills', 'claude-skill', body('claude-skill', 'home'))
    expect((await load('claude-skill')).hookType).toBe('deny')
  })
})
