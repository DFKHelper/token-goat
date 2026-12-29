import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tokensSavedToday } from '../src/cli_statusline.js'
import { globalDbPath } from '../src/constants.js'
import { clearPerRequestCaches } from '../src/reset.js'
import { getGlobalDb } from '../src/stats.js'
import { costPerCall, neverTouchedAgain, parseTranscript } from '../src/waste.js'

// HAND-DERIVED: the transcript lines mirror tests/waste.test.ts (assistant tool_use then user tool_result, with a cwd on the line); the paths and expected verdicts are written by hand from the brief, not read from the matcher.

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-waste-spell-'))
})

afterEach(() => {
  vi.useRealTimers()
  getGlobalDb().exec('DELETE FROM stats')
  fs.rmSync(dir, { recursive: true, force: true })
})

function use(id: string, name: string, input: unknown, cwd: string): unknown {
  return { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }
}

function result(id: string): unknown {
  return { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(40) }] } }
}

function flagged(cwd: string, readPath: string, later: string): string[] {
  const file = path.join(dir, `t${Math.random().toString(36).slice(2)}.jsonl`)
  const lines = [use('t1', 'Read', { file_path: readPath }, cwd), result('t1'), use('t2', 'Bash', { command: later }, cwd), result('t2')]
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return neverTouchedAgain(costPerCall(parseTranscript(file))).map((f) => f.filePath)
}

describe('neverTouchedAgain recognizes the other spellings of a path', () => {
  const cwd = path.resolve(dir === undefined ? os.tmpdir() : os.tmpdir(), 'proj')
  const abs = path.join(cwd, 'src', 'a.ts')

  it('a Windows path used later with forward slashes counts as touched', () => {
    const win = 'C:\\proj\\src\\a.ts'
    expect(flagged('C:\\proj', win, 'cat C:/proj/src/a.ts')).toEqual([])
  })

  it('a path relative to the read folder, in a later shell command, counts as touched', () => {
    expect(flagged(cwd, abs, 'cat src/a.ts')).toEqual([])
  })

  it('a.ts is not touched by extra.ts, lib/src/a.ts or a.tsx', () => {
    const near = path.join(cwd, 'a.ts')
    for (const later of ['cat extra.ts', 'cat lib/src/a.ts', 'cat a.tsx', 'cat sub/a.ts']) expect(flagged(cwd, near, later)).toEqual([near])
  })

  it('an unrelated command still leaves the read untouched', () => {
    expect(flagged(cwd, abs, 'ls')).toEqual([abs])
  })

  it('a relative path written with ./ in front counts as touched', () => {
    expect(flagged(cwd, abs, 'cat ./src/a.ts')).toEqual([])
  })

  it('a relative path with Windows separators, with or without .\\ in front, counts as touched', () => {
    expect(flagged(cwd, abs, 'type src\\a.ts')).toEqual([])
    expect(flagged(cwd, abs, 'type .\\src\\a.ts')).toEqual([])
  })

  it('the Git Bash drive form /c/... of a Windows path counts as touched', () => {
    expect(flagged('C:\\proj', 'C:\\proj\\src\\a.ts', 'cat /c/proj/src/a.ts')).toEqual([])
  })

  it('a drive letter written in the other case counts as touched, in either separator', () => {
    expect(flagged('C:\\proj', 'C:\\proj\\src\\a.ts', 'cat c:/proj/src/a.ts')).toEqual([])
    expect(flagged('C:\\proj', 'C:\\proj\\src\\a.ts', 'type c:\\proj\\src\\a.ts')).toEqual([])
    expect(flagged('c:\\proj', 'c:\\proj\\src\\a.ts', 'cat C:/proj/src/a.ts')).toEqual([])
  })

  it('src/a.ts is not touched by lib/src/a.ts, ../src/a.ts or ..\\src\\a.ts', () => {
    for (const later of ['cat lib/src/a.ts', 'cat ../src/a.ts', 'cat ../../src/a.ts', 'type ..\\src\\a.ts', 'cat x./src/a.ts']) expect(flagged(cwd, abs, later)).toEqual([abs])
  })

  it('serializes each call input once for the whole run, however many files were read', () => {
    const file = path.join(dir, 'count.jsonl')
    const reads = ['a', 'b', 'c'].map((n) => path.join(cwd, 'src', `${n}.ts`))
    const lines = [
      ...reads.flatMap((p, i) => [use(`r${i}`, 'Read', { file_path: p }, cwd), result(`r${i}`)]),
      ...[1, 2, 3, 4].flatMap((i) => [use(`b${i}`, 'Bash', { command: `echo ${i}` }, cwd), result(`b${i}`)]),
    ]
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    const costs = costPerCall(parseTranscript(file))
    let serializations = 0
    for (const c of costs) {
      const original = c.input
      c.input = { toJSON: () => (serializations++, original) }
    }
    expect(neverTouchedAgain(costs)).toHaveLength(3)
    expect(serializations).toBeLessThanOrEqual(costs.length)
  })
})

describe('tokensSavedToday counts from local midnight', () => {
  function seed(ts: Date, tokens: number): void {
    getGlobalDb().prepare('INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, 0)').run(Math.floor(ts.getTime() / 1000), 'session_hint', tokens)
  }

  it('leaves out a saving from yesterday evening, though it is within 24 hours', () => {
    vi.useFakeTimers({ now: new Date(2026, 2, 10, 1, 0, 0), toFake: ['Date'] })
    seed(new Date(2026, 2, 9, 23, 0, 0), 500)
    seed(new Date(2026, 2, 10, 0, 30, 0), 7)
    expect(tokensSavedToday()).toBe(7)
  })

  it('on a day that is not 24 hours long, still starts at that day\'s midnight', () => {
    vi.useFakeTimers({ now: new Date(2026, 2, 8, 12, 0, 0), toFake: ['Date'] })
    seed(new Date(2026, 2, 7, 23, 59, 0), 900)
    seed(new Date(2026, 2, 8, 0, 1, 0), 3)
    expect(tokensSavedToday()).toBe(3)
  })

  it('is null and creates no database file when there is none yet', () => {
    const dbFile = globalDbPath()
    // The suite's isolated data folder, never a real one: refuse to delete anything outside the temp directory.
    expect(path.resolve(dbFile).startsWith(path.resolve(os.tmpdir()))).toBe(true)
    clearPerRequestCaches()
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbFile + suffix, { force: true })
    try {
      expect(tokensSavedToday()).toBeNull()
      expect(fs.existsSync(dbFile)).toBe(false)
    } finally {
      // The schema-applied memo still names the file just removed; clear it so the next open rebuilds the schema.
      clearPerRequestCaches()
    }
  })

  it('is null, not 0, when the totals could not be read in full', () => {
    const db = getGlobalDb()
    db.exec('ALTER TABLE stats_daily_rollup RENAME TO stats_daily_rollup_kept; CREATE TABLE stats_daily_rollup (day TEXT, kind TEXT)')
    try {
      expect(tokensSavedToday()).toBeNull()
    } finally {
      db.exec('DROP TABLE stats_daily_rollup; ALTER TABLE stats_daily_rollup_kept RENAME TO stats_daily_rollup')
    }
  })
})
