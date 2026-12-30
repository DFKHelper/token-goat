/** A cap of ours is not a saving: sqlite-query, pr-slice, a document piped to json-query, and dep-docs booked the whole uncapped answer or source minus what our own cap let through, so one query on a small database booked 697,047 bytes. The baseline is now what the reader would have received (deliveredOutputBytes for an output, PER_FILE_COUNTERFACTUAL_CEILING for a file side). Provenance: HAND-DERIVED. The sizes are computed from the generated input (rows, files, a README of made-up words) and the two constants, never read off the code under test; the gh reply shape follows tests/cli_pr_slice_stats.test.ts. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnSyncMock = vi.fn()
vi.mock('node:child_process', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, spawnSync: (...args: unknown[]) => spawnSyncMock(...args) }
})

const stdinText = { value: null as string | null }
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown> & { readFileSync: (...a: unknown[]) => unknown }
  const readFileSync = (target: unknown, ...rest: unknown[]) =>
    target === 0 && stdinText.value !== null ? stdinText.value : actual.readFileSync(target, ...rest)
  return { ...actual, default: { ...actual, readFileSync }, readFileSync }
})

const recordStatMock = vi.fn()
vi.mock('../src/stats.js', async (importOriginal) => {
  const original = (await importOriginal()) as Record<string, unknown>
  return { ...original, recordStat: (...args: unknown[]) => recordStatMock(...args) }
})

import { CLAUDE_CODE_PERSISTED_PREVIEW_BYTES } from '../src/delivery_cap.js'
import { runDepDocs } from '../src/dep_docs.js'
import { runPrSlice } from '../src/read_commands.js'
import { runSqliteQuery } from '../src/read_inspect.js'
import { runJsonQuery } from '../src/read_structured_data.js'
import { PER_FILE_COUNTERFACTUAL_CEILING } from '../src/util.js'

let tempDir: string
let savedOverride: string | undefined

function savedFor(kind: string): number {
  const rows = recordStatMock.mock.calls.filter((c) => c[0] === kind)
  expect(rows.length, `a ${kind} stat row`).toBeGreaterThan(0)
  return rows[rows.length - 1]![1] as number
}

function quiet(fn: () => void): void {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    fn()
  } finally {
    out.mockRestore()
    err.mockRestore()
  }
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cut-answer-'))
  recordStatMock.mockReset()
  spawnSyncMock.mockReset()
  stdinText.value = null
  savedOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
})
afterEach(() => {
  if (savedOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedOverride
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function bigDatabase(): string {
  const file = path.join(tempDir, 'big.db')
  const db = new Database(file)
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)')
  const insert = db.prepare('INSERT INTO t (id, name) VALUES (?, ?)')
  // One transaction: a row written on its own is a disk flush, and 4000 of those outlast the test limit on a slow disk.
  db.transaction(() => {
    for (let i = 0; i < 4000; i++) insert.run(i, `made up name ${i} `.repeat(12))
  })()
  db.close()
  return file
}

describe('sqlite-query', () => {
  it('on a harness that cuts a long Bash result, books no more than the preview it would have shown', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    quiet(() => runSqliteQuery({ file: bigDatabase(), sql: 'SELECT * FROM t' }))
    expect(savedFor('sqlite_query')).toBeLessThanOrEqual(CLAUDE_CODE_PERSISTED_PREVIEW_BYTES)
  })

  it('books no more than the per-file ceiling on a harness with no measured cap', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'codex'
    quiet(() => runSqliteQuery({ file: bigDatabase(), sql: 'SELECT * FROM t' }))
    expect(savedFor('sqlite_query')).toBeLessThanOrEqual(PER_FILE_COUNTERFACTUAL_CEILING)
  })

  it('a small result is still credited what the cut-free answer would have cost, never negative', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    quiet(() => runSqliteQuery({ file: bigDatabase(), sql: 'SELECT id FROM t LIMIT 3' }))
    expect(savedFor('sqlite_query')).toBeGreaterThanOrEqual(1)
  })
})

describe('pr-slice', () => {
  it('books no more than the preview the files list would have shown through gh', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    const files = Array.from({ length: 900 }, (_, i) => ({ path: `src/made/up/path_${i}.ts`, additions: i, deletions: 1 }))
    spawnSyncMock.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ files }) })
    let code: number | undefined
    quiet(() => {
      code = runPrSlice({ pr: '42', slice: 'files', repo: 'acme/widgets' })
    })
    expect(code).toBe(0)
    expect(savedFor('pr_slice')).toBeLessThanOrEqual(CLAUDE_CODE_PERSISTED_PREVIEW_BYTES)
  })
})

describe('a document piped to json-query', () => {
  it('books no more than the per-file ceiling for the piped text', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'codex'
    stdinText.value = JSON.stringify({ keep: 1, filler: 'made up words '.repeat(100_000) })
    let code: number | undefined
    quiet(() => {
      code = runJsonQuery({ file: '-', path: 'keep' })
    })
    expect(code).toBe(0)
    expect(savedFor('json_query')).toBeLessThanOrEqual(PER_FILE_COUNTERFACTUAL_CEILING)
  })
})

describe('dep-docs', () => {
  it('limits each source file to the per-file ceiling', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'codex'
    spawnSyncMock.mockReturnValue({ status: 128, stdout: '', stderr: 'not a git repository' })
    const pkg = path.join(tempDir, 'node_modules', 'made-up-pkg')
    fs.mkdirSync(pkg, { recursive: true })
    const pkgJson = JSON.stringify({ name: 'made-up-pkg', version: '1.0.0', description: 'made up' })
    fs.writeFileSync(path.join(pkg, 'package.json'), pkgJson)
    fs.writeFileSync(path.join(pkg, 'README.md'), '# made up\n\n' + 'made up words about nothing. '.repeat(20_000))
    const result = runDepDocs({ packageName: 'made-up-pkg', projectRoot: tempDir })
    expect(result.code).toBe(0)
    expect(savedFor('dep_docs')).toBeLessThanOrEqual(PER_FILE_COUNTERFACTUAL_CEILING + Buffer.byteLength(pkgJson, 'utf8'))
  })
})
