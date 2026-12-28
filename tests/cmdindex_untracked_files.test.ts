/** `token-goat index` takes the files git neither tracks nor ignores, as the worker's sweep does, and the coverage sentence counts the same list. Before this, the sentence counted a new untracked source file as missing, `index .` never indexed it, and the same notice came back after the printed fix. Driven through the real cmdIndex (no injected callback) against a real git repo: index, then the symbol resolves. The ignored untracked file is the control that the list is `git ls-files --cached --others --exclude-standard`, not every file on disk. Every expectation is HAND-DERIVED from the files written below. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdIndex } from '../src/cli.js'
import { closeAllDbs } from '../src/db.js'
import { indexCoverageLine, suggestedIndexCommand } from '../src/index_health.js'
import { querySymbols } from '../src/index_reader.js'
import { runBriefCore } from '../src/read_brief.js'

let TMP: string
let dbPath: string

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: TMP, stdio: 'ignore' })
}

function write(rel: string, name: string): void {
  fs.writeFileSync(path.join(TMP, rel), `export function ${name}(): number {\n  return 1\n}\n`)
}

beforeEach(() => {
  TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cmdindex-untracked-')))
  dbPath = path.join(TMP, 'index.db')
  git('init', '-q', '.')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  fs.writeFileSync(path.join(TMP, '.gitignore'), 'ignored_one.ts\nindex.db*\n')
  write('tracked_one.ts', 'zqTrackedOne')
  git('add', '-A')
  git('commit', '-qm', 'seed')
  write('fresh_one.ts', 'zqFreshOne')
  write('ignored_one.ts', 'zqIgnoredOne')
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('cmdIndex and a file git neither tracks nor ignores', () => {
  it('indexes it, leaves the ignored file out, and reports full coverage', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await cmdIndex(TMP, { dbPath })
    } finally {
      spy.mockRestore()
    }
    expect(querySymbols({ name: 'zqTrackedOne', limit: 10 }, dbPath).length).toBe(1)
    expect(querySymbols({ name: 'zqFreshOne', limit: 10 }, dbPath).length).toBe(1)
    expect(querySymbols({ name: 'zqIgnoredOne', limit: 10 }, dbPath).length).toBe(0)
    expect(indexCoverageLine(dbPath, TMP)).toBe('indexed 2 of 2 files in this project')
  })
})

describe('the printed index command names the project it is for', () => {
  it('names the root when it is not the current folder, and stays "." for the current folder', () => {
    const forward = TMP.replace(/\\/g, '/')
    expect(suggestedIndexCommand(TMP)).toBe(`token-goat index "${forward}"`)
    expect(suggestedIndexCommand(process.cwd())).toBe('token-goat index .')
  })
})

describe('brief on a symbol nothing calls, in a partly indexed project', () => {
  it('prints the coverage sentence beside the bare zero', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await cmdIndex(TMP, {})
    } finally {
      spy.mockRestore()
    }
    write('later_one.ts', 'zqLaterOne')
    const out = runBriefCore({ spec: 'tracked_one.ts::zqTrackedOne', projectRoot: TMP })
    expect(out.code).toBe(0)
    expect(out.text).toContain('Callers (0)')
    expect(out.text).toContain('indexed 2 of 3 files in this project, 1 not indexed')
  })

  it('adds nothing when every file is indexed', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await cmdIndex(TMP, {})
    } finally {
      spy.mockRestore()
    }
    const out = runBriefCore({ spec: 'tracked_one.ts::zqTrackedOne', projectRoot: TMP })
    expect(out.text).toContain('Callers (0)')
    expect(out.text).not.toContain('not indexed')
  })
})
