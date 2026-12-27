// HAND-DERIVED: the stored entries are made by storeOutput with a source file each, the session ids are synthetic, and the entry times are set with a fake Date so the newest entry belongs to another session.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdSkillDiff, cmdSkillSection } from '../src/cli_skills.js'
import { setSkillOutputsDirForTesting, setSkillsSourceDirForTesting, storeOutput } from '../src/skill_cache.js'
import * as readDeny from '../src/read_deny.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

vi.mock('../src/read_deny.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, readDenial: vi.fn(original['readDenial'] as (target: string) => string | null) }
})

const NAME = 'deploy'
const MINE = 'sess-mine-w266'
const OTHER = 'sess-other-w266'
let root: string
let stdout: string[]
let writeSpy: WriteSpy
let savedSession: string | undefined

function skillFile(file: string, body: string): string {
  const full = join(root, file)
  writeFileSync(full, ['# Doc', '', '## Usage', body, ''].join('\n'), 'utf-8')
  return full
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tg-skill-own-session-'))
  setSkillOutputsDirForTesting(join(root, 'outputs'))
  setSkillsSourceDirForTesting(join(root, 'claude-skills'))
  savedSession = process.env['CLAUDE_CODE_SESSION_ID']
  stdout = []
  writeSpy = spyOnWrite(process.stdout, stdout)
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
  writeSpy.mockRestore()
  if (savedSession === undefined) delete process.env['CLAUDE_CODE_SESSION_ID']
  else process.env['CLAUDE_CODE_SESSION_ID'] = savedSession
  vi.mocked(readDeny.readDenial).mockClear()
  setSkillOutputsDirForTesting(null)
  setSkillsSourceDirForTesting(null)
  rmSync(root, { recursive: true, force: true })
})

async function storeAt(ms: number, session: string, file: string): Promise<void> {
  vi.setSystemTime(ms)
  await storeOutput(session, NAME, `cached body of ${file} at ${ms}`, { sourcePath: file })
}

describe('skill-section and skill-diff judge the skill this session loaded', () => {
  it('skill-section prints this session\'s skill, not the newest one another session stored', async () => {
    await storeAt(1_000_000, MINE, skillFile('mine.md', 'text of my own session'))
    await storeAt(2_000_000, OTHER, skillFile('other.md', 'text of the other session'))
    process.env['CLAUDE_CODE_SESSION_ID'] = MINE
    await cmdSkillSection(NAME, 'Usage')
    const printed = stdout.join('')
    expect(printed).toContain('text of my own session')
    expect(printed).not.toContain('text of the other session')
  })

  it('skill-section with no record for the session still finds the newest source', async () => {
    await storeAt(1_000_000, OTHER, skillFile('older.md', 'older text'))
    await storeAt(2_000_000, OTHER, skillFile('newer.md', 'newer text'))
    process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-unknown-w266'
    await cmdSkillSection(NAME, 'Usage')
    expect(stdout.join('')).toContain('newer text')
  })

  it('skill-diff judges the read rules against this session\'s own source as well', async () => {
    const mine = skillFile('mine.md', 'text of my own session')
    await storeAt(1_000_000, MINE, mine)
    await storeAt(2_000_000, OTHER, skillFile('other1.md', 'one'))
    await storeAt(3_000_000, OTHER, skillFile('other2.md', 'two'))
    process.env['CLAUDE_CODE_SESSION_ID'] = MINE
    await cmdSkillDiff(NAME)
    const judged = vi.mocked(readDeny.readDenial).mock.calls.map((c) => c[0])
    expect(judged).toContain(mine)
  })
})
