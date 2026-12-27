/** Regression: `token-goat index` printed `Indexed 0 files`, exited 0 and recorded the project as indexed when the read rules could not be checked for any file, so a broken settings file looked like an empty project. A denied file (rules read fine) keeps its old result. HAND-DERIVED: the rule check is stood in for by read_deny's own verdict seam, answering `unknown` or `denied` per case; the expected outputs are the exit code, the stderr line, and the indexed-roots record. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ReadDenyMod from '../src/read_deny.js'
import type * as IndexedRootsMod from '../src/indexed_roots.js'

const verdictOf = vi.hoisted(() => ({ value: 'unknown' as 'unknown' | 'denied' }))
vi.mock('../src/read_deny.js', async (orig) => {
  const actual = await orig<typeof ReadDenyMod>()
  return {
    ...actual,
    indexVerdict: () => verdictOf.value,
    assertReadAllowed: (...a: Parameters<typeof actual.assertReadAllowed>) => {
      if (String(a[0]).includes('tg-unreadable-rules-')) throw new Error('settings.json could not be parsed')
      return actual.assertReadAllowed(...a)
    },
  }
})

import { cmdIndex } from '../src/cli.js'
import { closeAllDbs } from '../src/db.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'

vi.mock('../src/indexed_roots.js', async (orig) => ({ ...(await orig<typeof IndexedRootsMod>()), recordIndexedRoot: vi.fn() }))

let TMP: string
let dbPath: string

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: TMP, stdio: 'ignore' })
}

beforeEach(() => {
  TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unreadable-rules-')))
  dbPath = path.join(TMP, 'index.db')
  git('init', '-q', '.')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  fs.writeFileSync(path.join(TMP, 'a.ts'), 'export function a() {}\n')
  git('add', 'a.ts')
  git('commit', '-q', '-m', 'x')
  vi.mocked(recordIndexedRoot).mockClear()
  process.exitCode = undefined
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  process.exitCode = undefined
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function run(): Promise<string> {
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  try {
    await cmdIndex(TMP, { dbPath })
    return [...err.mock.calls, ...out.mock.calls].map((c) => String(c[0])).join('')
  } finally {
    err.mockRestore()
    out.mockRestore()
  }
}

describe('cmdIndex when the read rules cannot be checked', () => {
  it('counts the skipped file, names the settings problem, exits 1 and does not record the root', async () => {
    verdictOf.value = 'unknown'
    const text = await run()
    expect(text).toContain('skipped 1 file because the read rules could not be checked: settings.json could not be parsed')
    expect(process.exitCode).toBe(1)
    expect(recordIndexedRoot).not.toHaveBeenCalled()
  })

  it('a denied file keeps today\'s result: no error, exit 0, root recorded', async () => {
    verdictOf.value = 'denied'
    const text = await run()
    expect(text).not.toContain('could not be checked')
    expect(process.exitCode).toBeUndefined()
    expect(recordIndexedRoot).toHaveBeenCalledTimes(1)
  })
})
