import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

// Stub config so the overflow guard has a deterministic budget instead of a real config.toml.
vi.mock('../src/config.js', () => ({
  loadConfig: vi.fn(),
}))

import { parseLcov } from '../src/coverage_query.js'
import { runCoverageReportGaps } from '../src/read_inspect.js'
import { loadConfig } from '../src/config.js'

const mockLoadConfig = vi.mocked(loadConfig)

function capture(fn: () => void): { stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = (s: string) => { stderr += s; return true }
  try {
    fn()
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stdout as any).write = origOut
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stderr as any).write = origErr
  }
  return { stdout, stderr }
}

// Provenance: HAND-DERIVED from the lcov.info record grammar (SF/DA/end_of_record); the shard reports are two runs of one suite joined with cat.
const TWO_FILES = 'SF:src/clean.ts\nDA:1,1\nDA:2,1\nend_of_record\nSF:src/partial.ts\nDA:1,1\nDA:2,0\nend_of_record\n'

describe('coverage-report-gaps --file for a file the report does not hold', () => {
  let tempDir: string
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cov-scope-'))
    vi.clearAllMocks()
    mockLoadConfig.mockReturnValue({
      redaction: { custom_patterns: [], strict: false }, overflow_guard: { enabled: true, max_tokens: 25000 },
    } as unknown as ReturnType<typeof loadConfig>)
  })
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('says the file is not in the report and returns 1', () => {
    const f = path.join(tempDir, 'lcov.info')
    fs.writeFileSync(f, TWO_FILES)
    let code = -1
    const { stdout, stderr } = capture(() => { code = runCoverageReportGaps({ file: f, fileFilter: 'src/never_imported.ts' }) })
    expect(stdout).not.toContain('100%')
    expect(stderr).toContain('src/never_imported.ts')
    expect(stderr).toContain('not in the report')
    expect(code).toBe(1)
  })

  it('keeps the present answer for a file the report holds fully covered', () => {
    const f = path.join(tempDir, 'lcov.info')
    fs.writeFileSync(f, TWO_FILES)
    let code = -1
    const { stdout } = capture(() => { code = runCoverageReportGaps({ file: f, fileFilter: 'src/clean.ts' }) })
    expect(stdout).toContain('No coverage gaps found')
    expect(code).toBe(0)
  })

  it('also returns 1 under --json', () => {
    const f = path.join(tempDir, 'lcov.info')
    fs.writeFileSync(f, TWO_FILES)
    let code = -1
    const { stderr } = capture(() => { code = runCoverageReportGaps({ file: f, fileFilter: 'nope.ts', json: true }) })
    expect(stderr).toContain('not in the report')
    expect(code).toBe(1)
  })
})

describe('parseLcov with joined shard reports', () => {
  it('lists a file once and adds up its hits', () => {
    const shards = 'SF:src/a.ts\nDA:1,1\nDA:2,0\nFN:1,f\nFNDA:1,f\nBRDA:2,0,0,0\nend_of_record\n'
      + 'SF:src/a.ts\nDA:1,0\nDA:2,3\nFN:1,f\nFNDA:0,f\nBRDA:2,0,0,2\nend_of_record\n'
      + 'SF:src/b.ts\nDA:1,0\nend_of_record\n'
    const report = parseLcov(shards)
    expect(report.files.map((x) => x.filePath)).toEqual(['src/b.ts'])
    const partial = parseLcov(shards.replace('DA:2,3', 'DA:2,0'))
    const a = partial.files.find((x) => x.filePath === 'src/a.ts')
    expect(partial.files.filter((x) => x.filePath === 'src/a.ts')).toHaveLength(1)
    expect(a?.linesTotal).toBe(2)
    expect(a?.linesHit).toBe(1)
    expect(a?.uncoveredLineRanges).toEqual([{ start: 2, end: 2 }])
    expect(a?.functionsTotal).toBe(1)
    expect(a?.functionsHit).toBe(1)
    expect(a?.branchesTotal).toBe(1)
    expect(a?.branchesHit).toBe(1)
  })
})
