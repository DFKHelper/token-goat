// HAND-DERIVED: the Copilot CLI project skill layout (.github/skills/<name>/SKILL.md with a name: line) is the one tests/hooks_skill_reload_deny.test.ts and src/copilot_skill_path.ts already read; the opencode shape is a stored body with no source path, which is what postSkillHandler stores for a skill outside Claude's skill folders.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { tempConfigPath } from './helpers/temp-config.js'
import { makeHookEvent } from './helpers/hook-event.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => tempConfigPath('tg-skill-file-path-scope.toml') }
})

import { preSkillHandler } from '../src/hooks_skill.js'
import { getSkillFilePath, setSkillOutputsDirForTesting, setSkillsSourceDirForTesting, storeOutput } from '../src/skill_cache.js'
import { clearModuleCaches } from '../src/reset.js'

const NAME = 'deploy'
let root: string
let projectA: string
let projectB: string
let savedDirs: string | undefined

function skillIn(project: string, body: string): string {
  const dir = path.join(project, '.github', 'skills', NAME)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'SKILL.md')
  fs.writeFileSync(file, '---\nname: ' + NAME + '\n---\n' + body + '\n')
  return file
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-scope-'))
  projectA = path.join(root, 'a')
  projectB = path.join(root, 'b')
  fs.mkdirSync(projectA, { recursive: true })
  fs.mkdirSync(projectB, { recursive: true })
  setSkillOutputsDirForTesting(path.join(root, 'outputs'))
  setSkillsSourceDirForTesting(path.join(root, 'claude-skills'))
  savedDirs = process.env['COPILOT_SKILLS_DIRS']
  delete process.env['COPILOT_SKILLS_DIRS']
  clearModuleCaches()
})

afterEach(() => {
  vi.restoreAllMocks()
  setSkillOutputsDirForTesting(null)
  setSkillsSourceDirForTesting(null)
  if (savedDirs !== undefined) process.env['COPILOT_SKILLS_DIRS'] = savedDirs
  fs.rmSync(root, { recursive: true, force: true })
})

describe('getSkillFilePath resolves the skill of this project, not another project that stored the same name', () => {
  it('Copilot CLI: project B gets its own file although project A stored the name first', async () => {
    const fileA = skillIn(projectA, 'body of A')
    const fileB = skillIn(projectB, 'body of B')
    await storeOutput('session-a', NAME, 'body of A', { sourcePath: fileA })
    expect(await getSkillFilePath(NAME, { cwd: projectB, sessionId: 'session-b' })).toBe(fileB)
  })

  it('prefers the entry this session stored over a newer entry of another session', async () => {
    const fileMine = path.join(root, 'mine', 'SKILL.md')
    const fileOther = path.join(root, 'other', 'SKILL.md')
    fs.mkdirSync(path.dirname(fileMine), { recursive: true })
    fs.mkdirSync(path.dirname(fileOther), { recursive: true })
    fs.writeFileSync(fileMine, 'mine')
    fs.writeFileSync(fileOther, 'other')
    await storeOutput('session-mine', NAME, 'mine', { sourcePath: fileMine })
    await storeOutput('session-other', NAME, 'other', { sourcePath: fileOther })
    expect(await getSkillFilePath(NAME, { cwd: projectB, sessionId: 'session-mine' })).toBe(fileMine)
  })

  it('skips a newer entry whose file is gone and takes the newest one that still exists', async () => {
    const fileOld = path.join(root, 'old', 'SKILL.md')
    fs.mkdirSync(path.dirname(fileOld), { recursive: true })
    fs.writeFileSync(fileOld, 'old')
    await storeOutput('session-old', NAME, 'old', { sourcePath: fileOld })
    await storeOutput('session-gone', NAME, 'gone', { sourcePath: path.join(root, 'gone', 'SKILL.md') })
    expect(await getSkillFilePath(NAME, { cwd: projectB, sessionId: 'session-new' })).toBe(fileOld)
  })

  it('opencode: a body stored with no source path is still found, as the stored body', async () => {
    await storeOutput('session-oc', 'oc-skill', 'the opencode body', { sourcePath: undefined })
    const found = await getSkillFilePath('oc-skill', { cwd: projectB, sessionId: 'session-oc' })
    expect(found, 'a stored body with no source path was reported as not found').not.toBeNull()
    expect(fs.readFileSync(found as string, 'utf8')).toContain('the opencode body')
  })
})

describe('a refused reload names a command only when that command would print the refused skill', () => {
  function reload(session: string, cwd: string) {
    return preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: NAME }, sessionId: session, raw: { cwd } }))
  }

  it('names skill-body when the command resolves to the file this session loaded', async () => {
    const fileB = skillIn(projectB, 'body of B')
    await storeOutput('session-b', NAME, 'body of B', { sourcePath: fileB })
    const out = await reload('session-b', projectB)
    expect(out.hookType).toBe('deny')
    expect(JSON.stringify(out)).toContain('skill-body')
  })

  it('names skill-body for an opencode skill that was stored with no source path', async () => {
    await storeOutput('session-oc', NAME, 'the opencode body', { sourcePath: undefined })
    const out = await reload('session-oc', projectB)
    expect(out.hookType).toBe('deny')
    expect(JSON.stringify(out)).toContain('skill-body')
  })

  it('lets the load run when the command would print another project’s skill of that name', async () => {
    const fileA = skillIn(projectA, 'refusal row body of A')
    skillIn(projectB, 'refusal row body of B')
    await storeOutput('session-a', NAME, 'refusal row body of A', { sourcePath: fileA })
    const out = await reload('session-a', projectB)
    expect(out.hookType).toBe('pass')
  })
})

describe('the first reload after a compaction runs, the second in the same stretch is refused', () => {
  afterEach(() => vi.useRealTimers())

  // Claude Code resolves the file through its skills folder and Copilot CLI through the project layout; the reload rule is the same, the Copilot row is the project layout, the Claude row an opencode-style stored body.
  it.each(['copilot', 'claude'])('%s: reload after compaction passes once, then is refused', async (host) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // The store stamps are monotonic in this process, so each row starts its fake clock later than the row before.
    const base = Date.now() + (host === 'copilot' ? 1_000_000_000 : 2_000_000_000)
    vi.setSystemTime(base)
    const file = host === 'copilot' ? skillIn(projectB, 'body') : undefined
    const loaded = () => storeOutput('session-c-' + host, NAME, 'body', { sourcePath: file })
    await loaded()
    const markCompacted = (await import('../src/session.js')).markCompacted
    vi.setSystemTime(base + 1_000_000)
    markCompacted()
    vi.setSystemTime(base + 2_000_000)
    const reload = () => preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: NAME }, sessionId: 'session-c-' + host, raw: { cwd: projectB } }))
    expect((await reload()).hookType).toBe('pass')
    await loaded()
    expect((await reload()).hookType).toBe('deny')
  })

  it('refuses a reload when no compaction happened since the load', async () => {
    const file = skillIn(projectB, 'body')
    await storeOutput('session-n', NAME, 'body', { sourcePath: file })
    const out = await preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: NAME }, sessionId: 'session-n', raw: { cwd: projectB } }))
    expect(out.hookType).toBe('deny')
  })
})
