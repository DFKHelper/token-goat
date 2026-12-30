/** Regression: one `refs` call asked the disk whether each result file still exists at several steps (the heal, the sink of dead rows, the printed rows), so the cost was a multiple of the file count; each distinct file is now checked once per command. Provenance: HAND-DERIVED, the seeded paths and counts are computed here, independent of the code. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type * as FingerprintModule from '../src/fingerprint.js'

const checks = vi.hoisted(() => ({ byPath: new Map<string, number>() }))

vi.mock('../src/fingerprint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof FingerprintModule>()
  return {
    ...actual,
    fileIsAbsent: (p: string): boolean => {
      checks.byPath.set(p, (checks.byPath.get(p) ?? 0) + 1)
      return actual.fileIsAbsent(p)
    },
  }
})

import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import { runRefs } from '../src/read_refs.js'

/** Well past the 25-file staleness cap, so the heal scans files it will not check. */
const FILES = 120
const SYMBOL = 'onceCheckedQuokka'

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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refs-once-'))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  const normalized = normalizePath(root)
  const insertRef = getDb(globalDbPath()).prepare('INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)')
  getDb(globalDbPath()).transaction(() => {
    for (let i = 0; i < FILES; i++) insertRef.run(`${normalized}/gone_${String(i).padStart(4, '0')}.ts`, SYMBOL, 1, 0, '')
  })()
})

afterAll(() => {
  cwdSpy.mockRestore()
  fs.rmSync(root, { recursive: true, force: true })
})

function worstRepeat(): number {
  return Math.max(0, ...checks.byPath.values())
}

describe('refs asks the disk about each result file once per command', () => {
  it.each([
    ['a plain listing', { spec: SYMBOL }],
    ['--top', { spec: SYMBOL, top: 1 }],
    ['--exclude-tests', { spec: SYMBOL, excludeTests: true }],
  ])('%s checks no file twice and still tags the deleted file it shows', (_label, opts) => {
    checks.byPath.clear()
    const stdout = capture(() => { runRefs(opts) })

    expect(stdout).toContain('DELETED')
    expect(checks.byPath.size).toBeGreaterThan(0)
    expect(worstRepeat()).toBe(1)
  })
})
