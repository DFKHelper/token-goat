/** A skill whose first load was refused (a slice or the headings handed over instead) is named by the restart packet and the pre-compact manifest, so the next compaction does not make the model ask for it again. Fixture provenance: HAND-DERIVED from the refusal rules in src/hooks_skill.ts (a body over 6000 bytes with a compact marker, or with enough headings); the skill files are synthetic temp SKILL.md files, the session ids are made up. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'
import { makeHookEvent } from './helpers/hook-event.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => tempConfigPath('tg-skill-refused-survives.toml') }
})
vi.mock('../src/bridges/registry.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, getHarnessName: () => 'copilot_cli' }
})
vi.mock('../src/git_async.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, runGitAsync: async () => ({ unfinished: false, exitCode: 1, stdout: '', stderr: '' }) }
})

import { buildManifest } from '../src/manifest.js'
import { buildResumePacket } from '../src/resume.js'
import { clearModuleCaches } from '../src/reset.js'
import { SESSIONS_SUBDIR } from '../src/session_store.js'
import { storeBlob } from '../src/disk_cache.js'
import { preSkillHandler } from '../src/hooks_skill.js'
import { setSkillOutputsDirForTesting, storeOutput } from '../src/skill_cache.js'

const SESSION = 'sess-refused-survives'
let root: string
let savedDirs: string | undefined

/** A SKILL.md over the 6000-byte first-load limit whose compact slice is the first few lines. */
function bigSkill(name: string, withMarker: boolean): string {
  const head = ['---', 'name: ' + name, '---', '# Title', '', '## Checklist', '- Step one','- Step two', ''].join('\n')
  return head + (withMarker ? '<!-- COMPACT_END -->\n' : '') + '\n## Details\n' + ('filler line of text that pads the body\n'.repeat(220))
}

function writeSkill(name: string, withMarker = true): string {
  const dir = path.join(root, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'SKILL.md')
  fs.writeFileSync(file, bigSkill(name, withMarker))
  return file
}

const load = (name: string, agentId?: string) => preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: name }, sessionId: SESSION, agentId }))

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-refused-'))
  clearModuleCaches()
  // After the cache reset, which clears the override.
  setSkillOutputsDirForTesting(path.join(root, 'outputs'))
  savedDirs = process.env['COPILOT_SKILLS_DIRS']
  process.env['COPILOT_SKILLS_DIRS'] = path.join(root, 'skills')
  expect(storeBlob(SESSIONS_SUBDIR, SESSION, { files: [], bashOutputs: [] })).toBe(true)
})

afterEach(() => {
  setSkillOutputsDirForTesting(null)
  if (savedDirs === undefined) delete process.env['COPILOT_SKILLS_DIRS']
  else process.env['COPILOT_SKILLS_DIRS'] = savedDirs
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a skill refused at its first load survives the next compaction', () => {
  it('is named by the restart packet and the manifest after the refusal, with a recall command that exists', async () => {
    writeSkill('refused-one')
    expect((await load('refused-one')).hookType).toBe('deny')
    const packet = (await buildResumePacket(SESSION)) ?? ''
    expect(packet).toContain('## Skills')
    expect(packet).toContain('refused-one')
    expect(packet).toContain('Step one')
    expect(packet).toContain('token-goat skill-body "refused-one"')
    const manifest = buildManifest(SESSION)
    expect(manifest).toContain('refused-one')
    expect(manifest).toContain('token-goat skill-body "refused-one"')
  })

  it('names a skill refused with its headings and no slice as well', async () => {
    const dir = path.join(root, 'skills', 'refused-tree')
    fs.mkdirSync(dir, { recursive: true })
    const sections = Array.from({ length: 8 }, (_, i) => '## Section ' + i + '\n' + 'filler line of text that pads it\n'.repeat(40)).join('\n')
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: refused-tree\n---\n# Title\n\n' + sections)
    expect((await load('refused-tree')).hookType).toBe('deny')
    expect((await buildResumePacket(SESSION)) ?? '').toContain('refused-tree')
    expect(buildManifest(SESSION)).toContain('refused-tree')
  })

  it('judges the next load as a first load again, not as an already loaded skill', async () => {
    writeSkill('refused-again')
    const first = await load('refused-again')
    const second = await load('refused-again')
    expect(second.hookType).toBe('deny')
    expect(JSON.stringify(second)).not.toContain('already loaded')
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('lists the skill once after a later successful load', async () => {
    const file = writeSkill('refused-then-loaded')
    expect((await load('refused-then-loaded')).hookType).toBe('deny')
    await storeOutput(SESSION, 'refused-then-loaded', fs.readFileSync(file, 'utf-8'), { sourcePath: file })
    const packet = (await buildResumePacket(SESSION)) ?? ''
    expect(packet.split('refused-then-loaded').length - 1).toBe(1)
    expect(buildManifest(SESSION)).not.toContain('refused-then-loaded')
  })

  it("keeps a subagent's refused skill out of its parent's packet and manifest", async () => {
    writeSkill('refused-by-agent')
    expect((await load('refused-by-agent', 'agent-one')).hookType).toBe('deny')
    expect(await buildResumePacket(SESSION)).not.toContain('refused-by-agent')
    expect(buildManifest(SESSION)).not.toContain('refused-by-agent')
  })

  it('keeps only the newest dozen refusals of a session', async () => {
    for (let i = 0; i < 15; i++) {
      writeSkill('bulk-skill-' + i)
      expect((await load('bulk-skill-' + i)).hookType).toBe('deny')
    }
    const files = fs.readdirSync(path.join(root, 'outputs')).filter((f) => f.endsWith('@refused'))
    expect(files.length).toBe(12)
    const manifest = buildManifest(SESSION)
    expect(manifest).toContain('bulk-skill-14')
    expect(manifest).not.toContain('bulk-skill-0"')
  })
})
