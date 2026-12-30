/** Regression: `refs --exclude-tests` turned every row's path into its display form through a filesystem walk, so a name spread over tens of thousands of files cost one walk per row; it now walks once per folder. Provenance: HAND-DERIVED, the paths, the counts and the test-file names are computed here, independent of the code. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type * as ContainmentModule from '../src/path_containment.js'
import type * as PathsModule from '../src/paths.js'

const walks = vi.hoisted(() => ({ count: 0 }))

vi.mock('../src/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PathsModule>()
  return {
    ...actual,
    toDisplayPath: (...args: Parameters<typeof actual.toDisplayPath>) => {
      walks.count++
      return actual.toDisplayPath(...args)
    },
  }
})

const containment = vi.hoisted(() => ({ count: 0 }))

vi.mock('../src/path_containment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ContainmentModule>()
  return {
    ...actual,
    isInsideRoot: (...args: Parameters<typeof actual.isInsideRoot>) => {
      containment.count++
      return actual.isInsideRoot(...args)
    },
  }
})

import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import { runRefs } from '../src/read_refs.js'

const SYMBOL = 'dirWalkedOnceQuokka'
/** Test-named files that the filter must drop, all in one folder. */
const TEST_FILES = 300
const SECOND_SYMBOL = 'dirWalkedOnceQuokkaTwo'
/** A name with no rows at all, so the only converted paths are the second symbol's one file. */
const ABSENT_SYMBOL = 'dirWalkedOnceQuokkaNone'
/** Rows of one file for the multi-symbol row: the byte baseline must not convert that one path once per row. */
const ONE_FILE_ROWS = 300

function capture(fn: () => void): string {
  let stdout = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  /* eslint-disable @typescript-eslint/no-explicit-any */
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  ;(process.stderr as any).write = () => true
  try {
    fn()
  } finally {
    ;(process.stdout as any).write = origOut
    ;(process.stderr as any).write = origErr
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return stdout
}

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refs-dirwalk-'))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  const normalized = normalizePath(root)
  const db = getDb(globalDbPath())
  const insertRef = db.prepare('INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)')
  db.transaction(() => {
    for (let i = 0; i < TEST_FILES; i++) insertRef.run(`${normalized}/pkg/a_${String(i).padStart(4, '0')}.test.ts`, SYMBOL, 1, 0, '')
    insertRef.run(`${normalized}/pkg/zz_live.ts`, SYMBOL, 1, 0, '')
    insertRef.run(`${normalized}/other/zz_live.ts`, SYMBOL, 1, 0, '')
    for (let line = 1; line <= ONE_FILE_ROWS; line++) insertRef.run(`${normalized}/pkg/zz_many.ts`, SECOND_SYMBOL, line, 0, '')
  })()
})

afterAll(() => {
  cwdSpy.mockRestore()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('--exclude-tests walks the filesystem once per folder, not once per row', () => {
  it('drops every test-named row, keeps the others, and converts far fewer paths than there are rows', () => {
    walks.count = 0
    const stdout = capture(() => { runRefs({ spec: SYMBOL, excludeTests: true, top: 5 }) })

    expect(stdout).toContain('2 references across 2 files')
    expect(stdout).not.toContain('.test.ts')
    expect(walks.count).toBeLessThan(TEST_FILES / 2)
  })

  it('a multi-symbol call over many rows of one file converts that path far fewer times than there are rows', () => {
    walks.count = 0
    const stdout = capture(() => { runRefs({ spec: `${SECOND_SYMBOL},${ABSENT_SYMBOL}`, top: 1 }) })

    expect(stdout).toContain('zz_many.ts')
    expect(walks.count).toBeLessThan(ONE_FILE_ROWS / 2)
  })

  it('asks whether a file is inside the project once per file, not once per row', () => {
    containment.count = 0
    const stdout = capture(() => { runRefs({ spec: SECOND_SYMBOL, top: 1 }) })

    expect(stdout).toContain('zz_many.ts')
    expect(containment.count).toBeGreaterThan(0)
    expect(containment.count).toBeLessThan(ONE_FILE_ROWS / 2)
  })
})
