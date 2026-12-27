/** Error text a stats report or the tool-error census prints came from a failing library, a tool server or a transcript, so it can carry a secret-shaped value and terminal control characters. Provenance: HAND-DERIVED. The token shape is the one tests/secret_redact.test.ts uses for a GitHub token; the control characters are an ESC colour sequence and a bell. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let _testDataDir: string
const TOKEN = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
const HOSTILE = `boom ${TOKEN} \u001b[31mred\u0007 end`

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, dataDir: () => _testDataDir }
})
vi.mock('../src/util.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, extractErrorMessage: () => HOSTILE }
})

import { runStats } from '../src/cli_stats.js'
import { closeAllDbs } from '../src/db.js'
import { clearModuleCaches } from '../src/reset.js'
import { getGlobalDb, noStatsMessage } from '../src/stats.js'
import { formatToolErrorCensus } from '../src/tool_error_census.js'

function breakRollupTable(): void {
  getGlobalDb().exec('DROP TABLE stats_daily_rollup; CREATE TABLE stats_daily_rollup (day TEXT, kind TEXT)')
}

function expectSafe(text: string): void {
  expect(text).not.toContain(TOKEN)
  // eslint-disable-next-line no-control-regex
  expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/)
}

beforeEach(() => {
  clearModuleCaches()
  _testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-error-safe-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(_testDataDir, { recursive: true, force: true })
})

describe('error text in reports', () => {
  it('noStatsMessage hides a secret and control characters in the rollup error', () => {
    getGlobalDb()
    breakRollupTable()
    const message = noStatsMessage(7)
    expect(message).toContain('stats_daily_rollup could not be read')
    expectSafe(message)
  })

  it('the stats text report hides them in the unknown-totals reason', () => {
    getGlobalDb()
    breakRollupTable()
    const chunks: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void chunks.push(a.map(String).join(' ')))
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => (chunks.push(String(c)), true))
    try {
      runStats({ windowDays: 0 })
    } finally {
      log.mockRestore()
      out.mockRestore()
    }
    const text = chunks.join('\n')
    expect(text).toMatch(/Total events:\s+unknown/)
    expectSafe(text)
  })

  it('the census hides them in an unknown error prefix', () => {
    const text = formatToolErrorCensus(
      { byTool: [], byModel: [], unknownPrefixes: [{ tool: 'Read', prefix: HOSTILE, count: 2 }] },
      { filesScanned: 1, windowDays: 0 },
    )
    expect(text).toContain('boom')
    expectSafe(text)
  })
})
