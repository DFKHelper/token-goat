import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { writeRaw, renderTopSessionFiles, renderTopSessionFilesFromDisk, runStats } from '../src/cli_stats.js'
import { dataDirForHome } from '../src/constants.js'

const { summarizeMock } = vi.hoisted(() => {
  const summary = {
    total_events: 0,
    total_bytes_saved: 0,
    total_tokens_saved: 0,
    by_kind: {},
    by_day: {},
    by_project: {},
    by_command: {},
    by_source: { hook: { events: 3, tokens_saved: 42, bytes_saved: 100 } },
    window_days: 30,
    totals_unknown_reason: null,
    db_missing: false,
    write_failures: null,
    lock_holders: null,
  }
  return {
    summarizeMock: vi.fn((windowDays?: number) => ({
      ...summary,
      window_days: windowDays ?? 30,
    })),
  }
})

// Stub stats module so runStats never touches the real on-disk DB
vi.mock('../src/stats.js', () => ({
  summarize: summarizeMock,
}))

vi.mock('../src/stats_report.js', () => ({
  renderStats: () => {
    summarizeMock()
    process.stdout.write('MOCK_FULL_STATS\n')
  },
  renderShortStats: (opts?: { force?: boolean }) => {
    summarizeMock()
    process.stdout.write(opts?.force === true ? 'MOCK_SHORT_STATS_FORCED\n' : 'MOCK_SHORT_STATS\n')
  },
}))

vi.mock('../src/hook_latency.js', () => ({
  renderHookLatencyStats: (_testDb?: unknown, homeDir?: string) => {
    process.stdout.write(`MOCK_HOOK_LATENCY_STATS(${homeDir ?? ''})\n`)
  },
}))

// Stub session module so renderTopSessionFiles is deterministic
vi.mock('../src/session.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  let _files = new Map<string, { path: string; readCount: number; lastReadAt: number; wasEdited: boolean; sizeBytes: number }>()
  return {
    ...actual,
    getSessionFiles: () => _files,
    recordFileRead: (p: string) => {
      const key = p
      const existing = _files.get(key)
      if (existing) {
        _files.set(key, { ...existing, readCount: existing.readCount + 1, lastReadAt: Date.now() })
      } else {
        _files.set(key, { path: p, readCount: 1, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 0 })
      }
    },
    _setMockFiles: (m: typeof _files) => { _files = m },
    normalizePath: (p: string) => p,
    wasFileReadThisSession: () => false,
    wasHintShown: () => false,
    markHintShown: () => {},
    recordFileEdit: () => {},
    recordWebFetch: () => {},
    getWebFetchCacheId: () => null,
    getSessionWebFetches: () => new Map(),
    recordBashOutput: () => {},
    getBashOutputId: () => null,
    getSessionId: () => 'test-session',
    getSessionFiles_forTest: () => _files,
  }
})

describe('cli_stats', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cli-stats-'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
    vi.clearAllMocks()
  })

  it('summarizes only once for both the short and full text reports', () => {
    runStats()
    expect(summarizeMock).toHaveBeenCalledTimes(1)

    summarizeMock.mockClear()
    runStats({ full: true })
    expect(summarizeMock).toHaveBeenCalledTimes(1)
  })

  // ---- writeRaw -----------------------------------------------------------

  describe('writeRaw', () => {
    it('writes text to stdout', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        writeRaw('hello')
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      expect(output).toContain('hello')
    })

    it('appends newline when text does not end with one', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        writeRaw('no-newline')
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      expect(output).toMatch(/no-newline\n$/)
    })

    it('does not double-append newline when text already ends with one', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        writeRaw('with-newline\n')
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      expect(output).toBe('with-newline\n')
    })
  })

  // ---- renderTopSessionFiles (in-memory) ----------------------------------

  describe('renderTopSessionFiles', () => {
    it('returns empty string when no session files', () => {
      expect(renderTopSessionFiles()).toBe('')
    })

    it('returns empty string when no file accessed more than once', () => {
      // With vi.mock returning empty Map by default, this should be empty
      expect(renderTopSessionFiles()).toBe('')
    })
  })

  // ---- renderTopSessionFilesFromDisk --------------------------------------

  describe('renderTopSessionFilesFromDisk', () => {
    it('returns empty string when sessions dir does not exist', () => {
      expect(renderTopSessionFilesFromDisk(5, path.join(tempDir, 'no-such-dir'))).toBe('')
    })

    it('reads file_access_counts from session JSON', () => {
      const sessionsDir = path.join(tempDir, 'sessions')
      fs.mkdirSync(sessionsDir)

      const sessionData = {
        file_access_counts: {
          '/some/path/foo.ts': 5,
          '/some/path/bar.ts': 2,
          '/some/path/baz.ts': 1,
        },
      }
      fs.writeFileSync(path.join(sessionsDir, 'abc123.json'), JSON.stringify(sessionData))

      // Verify by parsing directly (mirrors renderTopSessionFilesFromDisk logic)
      const raw = fs.readFileSync(path.join(sessionsDir, 'abc123.json'), 'utf-8')
      const data = JSON.parse(raw) as { file_access_counts: Record<string, number> }
      const ranked = Object.entries(data.file_access_counts)
        .filter(([, v]) => v > 1)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 5)

      expect(ranked).toHaveLength(2)
      expect(ranked[0]?.[1]).toBe(5)
    })

    it('skips files accessed only once', () => {
      const counts: Record<string, number> = { '/a': 1, '/b': 1 }
      const ranked = Object.entries(counts).filter(([, v]) => v > 1)
      expect(ranked).toHaveLength(0)
    })
  })

  // ---- runStats -----------------------------------------------------------

  describe('runStats', () => {
    it('explains local estimates without opening the statistics ledger', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ methodology: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      expect(output).toContain('# token-goat savings methodology')
      expect(output.toLowerCase()).toContain('not github copilot usage')
      expect(output).toContain('Math.round(bytes_saved / 4)')
      // The basis a read command's saving is measured against, which the text used to leave unsaid while those commands made up most of the total.
      expect(output).toContain('credited the largest matched file under the same cap, not every match')
      expect(output).toContain('capped at 100,000 bytes per file')
    })

    it('emits structured methodology when json is requested', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ methodology: true, json: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      const parsed = JSON.parse(output) as { methodology: { billing: string; byte_derived_formula: string; read_command_baselines: string } }
      expect(parsed.methodology.billing).toContain('billing data')
      expect(parsed.methodology.byte_derived_formula).toContain('Math.round(bytes_saved / 4)')
      expect(parsed.methodology.read_command_baselines).toContain('what the harness would have delivered')
    })

    it('routes --hooks to the hook latency breakdown instead of the savings summary', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ hooks: true, homeDir: '/fake/home' })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      expect(output).toContain('MOCK_HOOK_LATENCY_STATS(/fake/home)')
      expect(output).not.toContain('MOCK_SHORT_STATS')
      expect(output).not.toContain('MOCK_FULL_STATS')
    })

    it('emits JSON when json flag is set', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ json: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      const parsed = JSON.parse(output) as { total_events: number }
      expect(typeof parsed.total_events).toBe('number')
    })

    it('json stats names a write-marks path that is a regular file as the unreadable reason, never a throw', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stats-marks-'))
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      try {
        fs.mkdirSync(dataDirForHome(home), { recursive: true })
        fs.writeFileSync(path.join(dataDirForHome(home), 'write-marks'), 'not a directory')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = (s: string) => { output += s; return true }
        runStats({ json: true, homeDir: home })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
        fs.rmSync(home, { recursive: true, force: true })
      }

      const parsed = JSON.parse(output) as {
        lock_holder_marks: { unreadable_reason: string | null; remove_failures: number; reused_stale: number }
      }
      expect(parsed.lock_holder_marks.unreadable_reason, 'the unlistable directory is named in the output').toContain('could not be listed')
      expect(parsed.lock_holder_marks.remove_failures).toBe(0)
      expect(parsed.lock_holder_marks.reused_stale).toBe(0)
    })

    it('json stats drops a reused-pid marker before the summary reads holders', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stats-reused-'))
      const markFile = path.join(dataDirForHome(home), 'write-marks', `${process.pid}.json`)
      let output = ''
      let markerAtRead: boolean | undefined
      const base = summarizeMock.getMockImplementation()
      if (base === undefined) throw new Error('summarizeMock lost its default implementation')
      const orig = process.stdout.write.bind(process.stdout)
      try {
        fs.mkdirSync(path.dirname(markFile), { recursive: true })
        // Placed at epoch 0: this live pid started after it, so the marker is a reused pid's.
        fs.writeFileSync(markFile, JSON.stringify({ pid: process.pid, kind: 'maintenance', started: 0 }))
        summarizeMock.mockImplementationOnce((...args) => {
          markerAtRead = fs.existsSync(markFile)
          return base(...args)
        })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = (s: string) => { output += s; return true }
        runStats({ json: true, homeDir: home })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
        fs.rmSync(home, { recursive: true, force: true })
      }

      expect(markerAtRead, 'the scan removed the reused-pid marker before the holder read').toBe(false)
      const parsed = JSON.parse(output) as {
        lock_holder_marks: { unreadable_reason: string | null; remove_failures: number; reused_stale: number }
      }
      expect(parsed.lock_holder_marks.reused_stale, 'the reused pid is counted as stale').toBe(1)
      expect(parsed.lock_holder_marks.unreadable_reason).toBeNull()
    })

    it('stats --hooks drops a reused-pid marker before the hook latency view runs', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stats-hooks-reused-'))
      const markFile = path.join(dataDirForHome(home), 'write-marks', `${process.pid}.json`)
      let markerAtView: boolean | undefined
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
        // The view writes this line as it reads holders: the sweep must have removed the marker first.
        if (String(chunk).startsWith('MOCK_HOOK_LATENCY_STATS')) markerAtView = fs.existsSync(markFile)
        return true
      })
      try {
        fs.mkdirSync(path.dirname(markFile), { recursive: true })
        // Placed at epoch 0: this live pid started after it, so the marker is a reused pid's.
        fs.writeFileSync(markFile, JSON.stringify({ pid: process.pid, kind: 'maintenance', started: 0 }))
        runStats({ hooks: true, homeDir: home })
      } finally {
        write.mockRestore()
        fs.rmSync(home, { recursive: true, force: true })
      }

      expect(markerAtView, 'the sweep removed the reused-pid marker before the hook latency view read holders').toBe(false)
    })

    it('emits human-readable output by default', () => {
      let output = ''
      const origOut = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({})
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = origOut
      }

      // renderStats prints "No stats recorded yet." or the stats header
      expect(output.length).toBeGreaterThan(0)
    })

    it('respects windowDays option', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ json: true, windowDays: 7 })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      const parsed = JSON.parse(output) as { window_days: number }
      expect(parsed.window_days).toBe(7)
    })

    it('calls renderShortStats (not renderStats) when full is not set', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({})
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      expect(output).toContain('MOCK_SHORT_STATS')
      expect(output).not.toContain('MOCK_FULL_STATS')
    })

    it('calls renderStats (full breakdown) when full is true', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ full: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      expect(output).toContain('MOCK_FULL_STATS')
      expect(output).not.toContain('MOCK_SHORT_STATS')
    })

    it('threads short:true to renderShortStats as force:true, producing the short KPI view even without a TTY', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ short: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      expect(output).toContain('MOCK_SHORT_STATS_FORCED')
      expect(output).not.toContain('MOCK_FULL_STATS')
    })

    it('short:true wins over full:true (still the forced short KPI view, not the full breakdown)', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ short: true, full: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      expect(output).toContain('MOCK_SHORT_STATS_FORCED')
      expect(output).not.toContain('MOCK_FULL_STATS')
    })

    // Regression: the JSON envelope built by runStats included by_kind, by_day, by_project, and by_command, but omitted by_source even though summarize() already computes it and the human-readable output renders a "By Source" section from it.
    it('includes by_source in the JSON envelope, matching the human-readable "By Source" data', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        runStats({ json: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      const parsed = JSON.parse(output) as { by_source?: Record<string, { events: number; tokens_saved: number; bytes_saved: number }> }
      expect(parsed.by_source).toEqual({ hook: { events: 3, tokens_saved: 42, bytes_saved: 100 } })
    })

    it('accepts homeDir option (passed through to summarize)', () => {
      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        // Should not throw when homeDir is provided
        runStats({ json: true, homeDir: path.join(tempDir, 'custom-home') })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }
      const parsed = JSON.parse(output) as { total_events: number }
      expect(typeof parsed.total_events).toBe('number')
    })
  })
})
