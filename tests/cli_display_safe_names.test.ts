/** Regression: names and paths taken from files, transcripts and caches were printed raw in skill-list, skill-history, tokens, the statusline, the top-files block and the waste report, so a name holding a line break or a `[tg]` marker could pose as a token-goat line. JSON output keeps the exact name. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as PackModule from '../src/pack.js'

import { renderTopSessionFilesFromDisk } from '../src/cli_stats.js'
import { renderStatusline } from '../src/cli_statusline.js'
import { runWasteCommand } from '../src/cli_waste.js'
import { setSkillOutputsDirForTesting, storeOutput } from '../src/skill_cache.js'
import { runCliExitCode } from './helpers/run-cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// HAND-DERIVED: the marker token-goat prefixes its denies with, which a file name must not be able to forge.
const FORGED = '[tg] forged line'

// The budget estimate delegates to the real one unless a test sets a result, because a Windows file name cannot hold an escape byte.
const budgetOverride = vi.hoisted(() => ({ result: null as null | { entries: { rel_path: string; lines: number; tokens: number; size_bytes: number }[]; skipped: string[]; total_lines: number; total_tokens: number } }))
vi.mock('../src/pack.js', async (importOriginal) => {
  const original = await importOriginal<typeof PackModule>()
  return { ...original, estimateBudget: (...args: Parameters<typeof original.estimateBudget>) => budgetOverride.result ?? original.estimateBudget(...args) }
})

let dir: string
let outputsDir: string
let stdout: string[]
let writeSpy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-display-safe-'))
  outputsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-display-safe-out-'))
  setSkillOutputsDirForTesting(outputsDir)
  stdout = []
  writeSpy = spyOnWrite(process.stdout, stdout)
})

afterEach(() => {
  writeSpy.mockRestore()
  vi.restoreAllMocks()
  setSkillOutputsDirForTesting(null)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(outputsDir, { recursive: true, force: true })
})

describe('names printed in text output are display-safe', () => {
  it('tokens prints a file name holding a marker escaped, and --json keeps it exact', async () => {
    fs.writeFileSync(path.join(dir, `${FORGED}.md`), 'some text to count\n')
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    stdout.length = 0
    expect(await runCliExitCode(['tokens', '*.md'])).toBe(0)
    expect(stdout.join('')).not.toContain('[tg]')
    stdout.length = 0
    expect(await runCliExitCode(['tokens', '*.md', '--tree'])).toBe(0)
    expect(stdout.join('')).not.toContain('[tg]')
    stdout.length = 0
    expect(await runCliExitCode(['tokens', '*.md', '--json'])).toBe(0)
    expect(JSON.parse(stdout.join('')).entries[0].rel_path).toContain('forged line.md')
  })

  it('the statusline escapes a project and a model name', () => {
    const line = renderStatusline({ project: `a\n${FORGED}`, model: `m\n${FORGED}`, contextPct: null, indexPending: null, savedToday: null })
    expect(line).not.toContain('\n')
    expect(line).not.toContain('[tg]')
  })

  it('the statusline escapes an escape byte in a project and a model name', () => {
    const ESC = String.fromCharCode(27)
    const line = renderStatusline({ project: `p${ESC}[2Jq`, model: `m${ESC}[2Jn`, contextPct: null, indexPending: null, savedToday: null })
    // The line's own colour codes start with the escape byte, so the names' sequences are what must be gone.
    expect(line).not.toContain(`${ESC}[2J`)
  })

  it('tokens prints a file name holding an escape byte escaped in the table and the tree', async () => {
    const ESC = String.fromCharCode(27)
    // A Windows file name cannot hold the byte, so the budget result carries it.
    budgetOverride.result = { entries: [{ rel_path: `dd${ESC}[2Jx/aa${ESC}[2Jb.md`, lines: 1, tokens: 5, size_bytes: 20 }], skipped: [], total_lines: 1, total_tokens: 5 }
    try {
      vi.spyOn(process, 'cwd').mockReturnValue(dir)
      stdout.length = 0
      expect(await runCliExitCode(['tokens', '*.md'])).toBe(0)
      expect(stdout.join('')).toContain('aa')
      expect(stdout.join('')).not.toContain(ESC)
      stdout.length = 0
      expect(await runCliExitCode(['tokens', '*.md', '--tree'])).toBe(0)
      expect(stdout.join('')).toContain('dd')
      expect(stdout.join('')).not.toContain(ESC)
    } finally {
      budgetOverride.result = null
    }
  })

  it('the top-files block escapes a path holding a line break', () => {
    const sessions = path.join(dir, 'sessions')
    fs.mkdirSync(sessions)
    fs.writeFileSync(path.join(sessions, 's.json'), JSON.stringify({ files: [{ path: `/p/a\n${FORGED}.ts`, readCount: 3 }] }))
    const rendered = renderTopSessionFilesFromDisk(5, sessions)
    expect(rendered).toContain('3x')
    expect(rendered.split('\n')).toHaveLength(2)
    expect(rendered).not.toContain('[tg]')
  })

  it('skill-list and skill-history escape a skill name', async () => {
    await storeOutput('sess-ds', `evil\n${FORGED}`, 'body text')
    for (const argv of [['skill-list'], ['skill-history']]) {
      stdout.length = 0
      expect(await runCliExitCode(argv)).toBe(0)
      const printed = stdout.join('')
      expect(printed).not.toContain('[tg]')
      expect(printed.split('\n').every((l) => !l.startsWith('[tg]') && !l.startsWith(' forged'))).toBe(true)
    }
  })

  it('the waste report escapes a tool name and a read path', async () => {
    const file = path.join(dir, 'session.jsonl')
    const lines = [
      { message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: `Evil\n${FORGED}`, input: { file_path: `/x/a\n${FORGED}` } }] } },
      { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'x'.repeat(4000) }] }] } },
    ]
    fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
    await runWasteCommand({ transcript: file })
    const printed = stdout.join('')
    expect(printed).toContain('Evil')
    expect(printed).not.toContain('[tg]')
    expect(printed.split('\n').some((l) => l.startsWith(' forged'))).toBe(false)
  })
})
