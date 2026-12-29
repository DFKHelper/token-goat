/** A first-load compact slice is handed over inline when it is at least 25% smaller than the body and at most 24000 bytes. Fixture provenance: HAND-DERIVED from the rule in src/hooks_skill.ts (OVERSIZED_FIRST_LOAD_THRESHOLD_BYTES 6000, COMPACT_INLINE_MAX_BYTES 24000); the skill files are synthetic temp SKILL.md files, the session id is made up. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'
import { makeHookEvent } from './helpers/hook-event.js'

const host = vi.hoisted(() => ({ name: 'copilot_cli' }))

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => tempConfigPath('tg-skill-inline-ratio.toml') }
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

const SESSION = 'sess-inline-ratio'
const LINE = 'filler line of text that pads the body\n'
let root: string
let savedDirs: string | undefined

/** A body of about `total` bytes whose compact slice (text before the marker) is about `fraction` of it, with no headings after the title so the heading tree never answers. */
function body(total: number, fraction: number): string {
  const sliceBytes = Math.floor(total * fraction)
  const head = '---\nname: ratio\n---\n'
  const slice = head + LINE.repeat(Math.max(1, Math.floor((sliceBytes - head.length) / LINE.length)))
  return slice + '<!-- COMPACT_END -->\n' + LINE.repeat(Math.max(1, Math.floor((total - sliceBytes) / LINE.length)))
}

function install(text: string): void {
  const base = host.name === 'copilot_cli' ? 'project-skills' : 'home-skills'
  const dir = path.join(root, base, 'ratio')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text)
}

const load = async () => {
  const out = await preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: 'ratio' }, sessionId: SESSION }))
  return out.hookType === 'deny' ? out.message : ''
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-ratio-'))
  clearModuleCaches()
  setSkillOutputsDirForTesting(path.join(root, 'outputs'))
  setSkillsSourceDirForTesting(path.join(root, 'home-skills'))
  savedDirs = process.env['COPILOT_SKILLS_DIRS']
  process.env['COPILOT_SKILLS_DIRS'] = path.join(root, 'project-skills')
  expect(storeBlob(SESSIONS_SUBDIR, SESSION, { files: [], bashOutputs: [] })).toBe(true)
})

afterEach(() => {
  setSkillOutputsDirForTesting(null)
  setSkillsSourceDirForTesting(null)
  if (savedDirs === undefined) delete process.env['COPILOT_SKILLS_DIRS']
  else process.env['COPILOT_SKILLS_DIRS'] = savedDirs
  fs.rmSync(root, { recursive: true, force: true })
})

describe.each(['copilot_cli', 'claude_code'])('the inline ratio on %s', (name) => {
  beforeEach(() => { host.name = name })

  it('inlines a slice of 60% of the body', async () => {
    install(body(10_000, 0.6))
    expect(await load()).toContain('is inlined below')
  })

  it('does not inline a slice of 80% of the body', async () => {
    install(body(10_000, 0.8))
    const message = await load()
    expect(message).not.toBe('')
    expect(message).not.toContain('is inlined below')
  })

  it('does not inline a slice of 40% that is over the byte limit', async () => {
    install(body(70_000, 0.4))
    const message = await load()
    expect(message).not.toBe('')
    expect(message).not.toContain('is inlined below')
  })
})
