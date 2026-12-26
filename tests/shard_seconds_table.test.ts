// Provenance: vitest lines FORMAT-DERIVED; GitHub stamp FORMAT-DERIVED, unchecked; table HAND-DERIVED.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = path.join(path.resolve(import.meta.dirname, '..'), 'scripts', 'test-durations.mjs')
const STAMP = '2026-12-25T17:35:12.1234567Z '
const LINUX_LOG = [
  `${STAMP} ✓ tests/cli.test.ts (108 tests | 6 skipped) 25112ms`,
  `${STAMP} ✓ tests/x.test.ts (2 tests) 1234ms`,
  `${STAMP} ✓ tests/quick.test.ts (1 test) 999ms`,
].join('\n')

describe('test-durations --shard-table', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  it('writes the platform set from timestamped logs, dropping files under a second and keeping the other sets', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-shard-table-'))
    const table = path.join(dir, 'shard-seconds.json')
    const log = path.join(dir, 'linux.log')
    writeFileSync(table, JSON.stringify({ darwin: { 'tests/old.test.ts': 3 }, linux: { 'tests/stale.test.ts': 7 }, win32: {} }))
    writeFileSync(log, LINUX_LOG)
    execFileSync(process.execPath, [SCRIPT, '--shard-table', table, 'linux', log], { encoding: 'utf8' })
    expect(JSON.parse(readFileSync(table, 'utf8'))).toEqual({
      darwin: { 'tests/old.test.ts': 3 },
      linux: { 'tests/cli.test.ts': 25.1, 'tests/x.test.ts': 1.2 },
      win32: {},
    })
  })

  it('starts the table again when the existing one is damaged', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-shard-table-'))
    const table = path.join(dir, 'shard-seconds.json')
    const log = path.join(dir, 'win.log')
    writeFileSync(table, '{ "linux": ')
    writeFileSync(log, LINUX_LOG)
    execFileSync(process.execPath, [SCRIPT, '--shard-table', table, 'win32', log], { encoding: 'utf8' })
    expect(JSON.parse(readFileSync(table, 'utf8'))).toEqual({ win32: { 'tests/cli.test.ts': 25.1, 'tests/x.test.ts': 1.2 } })
  })

  it('refuses a platform it does not know, with the usage exit code', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-shard-table-'))
    const table = path.join(dir, 'shard-seconds.json')
    const log = path.join(dir, 'solaris.log')
    writeFileSync(log, LINUX_LOG)
    const run = spawnSync(process.execPath, [SCRIPT, '--shard-table', table, 'solaris', log], { encoding: 'utf8' })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain('--shard-table')
  })
})
