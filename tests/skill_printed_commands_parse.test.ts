/** Every `token-goat skill-*` command the restart packet and the skill refusals print is run through the real command parser (the program buildProgram makes), so a printed option that no command has fails here. Fixture provenance: HAND-DERIVED from the texts in src/resume.ts::buildSkillsSection and src/hooks_skill.ts; the parser is the shipped one, its actions are never run. Skill files are synthetic temp files, session ids are made up. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'
import { makeHookEvent } from './helpers/hook-event.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => tempConfigPath('tg-skill-printed-commands.toml') }
})
vi.mock('../src/bridges/registry.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, getHarnessName: () => 'copilot_cli' }
})
vi.mock('../src/git_async.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, runGitAsync: async () => ({ unfinished: false, exitCode: 1, stdout: '', stderr: '' }) }
})

import { buildProgram } from '../src/cli.js'
import { buildResumePacket } from '../src/resume.js'
import { clearModuleCaches } from '../src/reset.js'
import { SESSIONS_SUBDIR } from '../src/session_store.js'
import { storeBlob } from '../src/disk_cache.js'
import { preSkillHandler } from '../src/hooks_skill.js'
import { setSkillOutputsDirForTesting, storeOutput } from '../src/skill_cache.js'

const SESSION = 'sess-printed-commands'
let root: string
let savedDirs: string | undefined

/** Split a printed command into words, honouring double quotes. */
function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? '')
}

/** The `token-goat <command>` strings inside backticks. */
function printedCommands(text: string): string[] {
  return [...text.matchAll(/`token-goat ([^`]+)`/g)].map((m) => m[1] ?? '')
}

/** Why the real parser would reject this command, or null when it accepts it. */
function parseProblem(command: string): string | null {
  const [sub, ...args] = words(command)
  const program = buildProgram()
  const found = program.commands.find((c) => c.name() === sub)
  if (found === undefined) return `no command named ${sub}`
  const { operands, unknown } = found.parseOptions(args)
  if (unknown.length > 0) return `${sub} has no option ${unknown.join(' ')}`
  const required = found.registeredArguments.filter((a) => a.required).length
  if (operands.length < required) return `${sub} needs ${required} argument(s)`
  return null
}

function skillFile(name: string, text: string): string {
  const dir = path.join(root, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'SKILL.md')
  fs.writeFileSync(file, text)
  return file
}

const denyText = (out: Awaited<ReturnType<typeof preSkillHandler>>): string => (out.hookType === 'deny' ? out.message : '')
const filler ='filler line of text that pads the body\n'.repeat(220)
const load = (name: string) => preSkillHandler(makeHookEvent({ toolName: 'Skill', toolInput: { skill: name }, sessionId: SESSION }))

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-cmds-'))
  clearModuleCaches()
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

describe('the skill commands the packet and the refusals print are accepted by the real parser', () => {
  it('rejects a command with an option that does not exist (the checker itself)', () => {
    expect(parseProblem('skill-body "x" --section DoD')).toContain('--section')
    expect(parseProblem('skill-body "x" --compact')).toBeNull()
    expect(parseProblem('skill-body')).toContain('argument')
  })

  const cases: Array<[string, () => Promise<string>]> = [
    ['the packet line for a skill with no checklist', async () => {
      const file = skillFile('plain', '# Plain\n\nJust prose.\n')
      await storeOutput(SESSION, 'plain', fs.readFileSync(file, 'utf-8'), { sourcePath: file })
      return (await buildResumePacket(SESSION)) ?? ''
    }],
    ['the packet line for a refused skill with a checklist', async () => {
      skillFile('refused-list', '---\nname: refused-list\n---\n## Checklist\n- Step one\n<!-- COMPACT_END -->\n\n## Details\n' + filler)
      await load('refused-list')
      return (await buildResumePacket(SESSION)) ?? ''
    }],
    ['the refusal that inlines a compact slice', async () => {
      skillFile('with-slice', '---\nname: with-slice\n---\n## Checklist\n- Step one\n<!-- COMPACT_END -->\n\n## Details\n' + filler)
      return denyText(await load('with-slice'))
    }],
    ['the refusal that hands over the headings', async () => {
      const sections = Array.from({ length: 8 }, (_, i) => '## Section ' + i + '\n' + 'filler line of text that pads it\n'.repeat(40)).join('\n')
      skillFile('with-tree', '---\nname: with-tree\n---\n# Title\n\n' + sections)
      return denyText(await load('with-tree'))
    }],
  ]
  for (const [label, produce] of cases) {
    it(`accepts every command in ${label}`, async () => {
      const text = await produce()
      const commands = printedCommands(text).filter((c) => c.startsWith('skill-'))
      expect(commands.length, `${label} printed no skill command`).toBeGreaterThan(0)
      for (const command of commands) expect(parseProblem(command), command).toBeNull()
    })
  }
})
