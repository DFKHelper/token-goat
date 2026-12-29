import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  fg,
  vlen,
  padL,
  padR,
  stripAnsiEscapes,
  fmtBytes,
  lerpRgb,
  colorStdout,
  C,
  RESET,
} from '../src/render/ansi.js'
import { renderStats, setStatsMessages } from '../src/render/stats_renderer.js'
import type { StatsData, TotalStats } from '../src/render/types.js'

// HAND-DERIVED: each input is an escape sequence written by hand from the ECMA-48 forms it names (SGR `CSI ... m`, OSC `ESC ] ... BEL`), and the expectation is the same string with those bytes removed -- computed from the input, not read off this module's own pattern. These moved here when `bash_compress.ts` was deleted: its `stripAnsiCodes` was a one-line alias for this function, so the assertions were always about this function and now say so. The two truncated-OSC cases are the ones that matter: an unterminated sequence must strip to end-of-string rather than leak its payload as visible text.
describe('stripAnsiEscapes', () => {
  it('removes SGR colour escape sequences', () => {
    expect(stripAnsiEscapes('\x1B[31mred\x1B[0m and \x1B[1;32mbold green\x1B[0m')).toBe('red and bold green')
  })

  it('removes OSC hyperlink/title sequences', () => {
    expect(stripAnsiEscapes('before\x1B]0;window title\x07after')).toBe('beforeafter')
  })

  it('returns plain text unchanged (fast path)', () => {
    expect(stripAnsiEscapes('no escapes here')).toBe('no escapes here')
  })

  it('strips a truncated OSC sequence with no BEL/ST terminator instead of leaking the dangling payload', () => {
    expect(stripAnsiEscapes('before\x1B]0;window title cut off mid-write')).toBe('before')
  })

  it('strips an unterminated OSC sequence to end-of-string rather than leaking its payload text after a 2-byte partial strip', () => {
    expect(stripAnsiEscapes('before\x1B]after')).toBe('before')
  })
})

describe('ANSI formatting', () => {
  it('fg creates foreground color escape sequence', () => {
    const result = fg(255, 128, 64)
    expect(result).toContain('\x1b[38;2;')
    expect(result).toContain('255;128;64')
  })

  it('vlen calculates visible length ignoring ANSI codes', () => {
    const ansiString = `${fg(255, 0, 0)}hello${RESET}`
    expect(vlen(ansiString)).toBe(5)
  })

  it('vlen returns correct length for plain text', () => {
    expect(vlen('hello')).toBe(5)
  })

  it('padL left-pads to target width', () => {
    const result = padL('hi', 10)
    expect(vlen(result)).toBe(10)
    expect(result.endsWith('hi')).toBe(true)
  })

  it('padR right-pads to target width', () => {
    const result = padR('hi', 10)
    expect(vlen(result)).toBe(10)
    expect(result.startsWith('hi')).toBe(true)
  })

  it('padL handles ANSI-coded strings correctly', () => {
    const colored = `${fg(255, 0, 0)}hi${RESET}`
    const result = padL(colored, 10)
    expect(vlen(result)).toBe(10)
  })

  it('stripAnsiEscapes removes all escape sequences', () => {
    const ansiString = `${fg(255, 0, 0)}hello${RESET} world`
    expect(stripAnsiEscapes(ansiString)).toBe('hello world')
  })

  it('stripAnsiEscapes handles plain text', () => {
    expect(stripAnsiEscapes('plain text')).toBe('plain text')
  })

  it('stripAnsiEscapes strips a terminated OSC 8 hyperlink down to just the visible link text', () => {
    const hyperlink = '\x1b]8;;http://example.com\x07visible text\x1b]8;;\x07'
    expect(stripAnsiEscapes(hyperlink)).toBe('visible text')
  })

  it('stripAnsiEscapes drops a truncated/unterminated OSC sequence at end of input without leaking raw escape bytes or eating preceding real content (regression)', () => {
    const truncated = 'before text\x1b]8;;http://example.com/never-closed'
    const result = stripAnsiEscapes(truncated)
    expect(result).toBe('before text')
    expect(result).not.toContain('\x1b')
  })

  it('stripAnsiEscapes drops a truncated/unterminated PM sequence (ESC ^) without leaking a raw escape byte or eating preceding real content (regression: ^ was missing from the bare-escape fallback range)', () => {
    const truncated = 'before text\x1b^some pm payload with no terminator'
    const result = stripAnsiEscapes(truncated)
    expect(result.startsWith('before text')).toBe(true)
    expect(result).not.toContain('\x1b')
  })

  it('stripAnsiEscapes drops a bare CSI introducer with no final byte at end of input (regression: [ was missing from the bare-escape fallback range)', () => {
    const truncated = 'before text\x1b['
    const result = stripAnsiEscapes(truncated)
    expect(result).toBe('before text')
    expect(result).not.toContain('\x1b')
  })

  it('vlen discounts the full Supplementary PUA-A range through its last code point U+FFFFD (regression: upper bound was transposed to U+FFFDD, leaking U+FFFDE..U+FFFFD)', () => {
    // U+FFFFD is the last code point of Supplementary Private Use Area-A (U+F0000..U+FFFFD). Each astral code point is two UTF-16 units, so an uncounted one reads as 4 rather than 2.
    expect(vlen(`a\u{FFFFD}b${RESET}`)).toBe(2)
    expect(vlen(`a\u{FFFDE}b${RESET}`)).toBe(2)
    // Boundaries already covered by the old range must keep working.
    expect(vlen(`a\u{F0000}b${RESET}`)).toBe(2)
    // A noncharacter just past the PUA-A range is not PUA and must still be counted.
    expect(vlen(`a\u{FFFFF}b${RESET}`)).toBe(4)
  })

  it('vlen discounts Private Use Area glyphs in a string carrying no escape sequence at all', () => {
    // The old shared helper returned early when the input held no ESC byte, so a Nerd Font icon in an uncoloured cell was counted at its UTF-16 length and skewed every padR/padL beside it.
    expect(vlen('a\u{E000}b')).toBe(2)
    expect(vlen('\u{F0000}')).toBe(0)
    expect(padR('a\u{E000}b', 5)).toBe('a\u{E000}b   ')
  })

  it('stripAnsiEscapes leaves Private Use Area characters alone, so model-facing content keeps its glyphs', () => {
    // PUA stripping is a width concern and belongs to vlen alone. This function cleans content -- file text, test-runner output, replayed terminal captures -- where deleting a glyph is data loss. Both inputs carry a RESET escape so the ESC fast path is passed and the body is actually rewritten, which is the case the old shared helper silently stripped PUA in.
    expect(stripAnsiEscapes(`a\u{E000}b${RESET}`)).toBe('a\u{E000}b')
    expect(stripAnsiEscapes(`a\u{F0000}b${RESET}`)).toBe('a\u{F0000}b')
  })

  it('lerpRgb interpolates colors', () => {
    const result = lerpRgb([0, 0, 0], [255, 255, 255], 0.5)
    expect(result[0]).toBe(128)
    expect(result[1]).toBe(128)
    expect(result[2]).toBe(128)
  })

  it('lerpRgb handles t=0', () => {
    const result = lerpRgb([100, 200, 50], [255, 100, 200], 0)
    expect(result).toEqual([100, 200, 50])
  })

  it('lerpRgb handles t=1', () => {
    const result = lerpRgb([100, 200, 50], [255, 100, 200], 1)
    expect(result).toEqual([255, 100, 200])
  })

  it('fmtBytes formats bytes correctly', () => {
    expect(fmtBytes(512)).toContain('B')
    expect(fmtBytes(1024)).toContain('KB')
    expect(fmtBytes(1024 * 1024)).toContain('MB')
    expect(fmtBytes(1024 * 1024 * 1024)).toContain('GB')
  })

  // HAND-DERIVED: powers of 1024 and values on both sides of the one-decimal carry.
  it('fmtBytes carries rounded values into the next binary unit', () => {
    expect(fmtBytes(1023)).toBe('1023B')
    expect(fmtBytes(1024)).toBe('1.0KB')
    expect(fmtBytes(1536)).toBe('1.5KB')
    expect(fmtBytes(1048524)).toBe('1023.9KB')
    expect(fmtBytes(1048525)).toBe('1.0MB')
    expect(fmtBytes(1048570)).toBe('1.0MB')
    expect(fmtBytes(1048575)).toBe('1.0MB')
    expect(fmtBytes(1048576)).toBe('1.0MB')
    expect(fmtBytes(1073689395)).toBe('1023.9MB')
    expect(fmtBytes(1073689396)).toBe('1.0GB')
    expect(fmtBytes(1073741000)).toBe('1.0GB')
    expect(fmtBytes(1073741823)).toBe('1.0GB')
    expect(fmtBytes(1099511627775)).toBe('1.0TB')
    expect(fmtBytes(1125899906842623)).toBe('1.0PB')
    expect(fmtBytes(-1048575)).toBe('-1.0MB')
    expect(fmtBytes(-2048)).toBe('-2.0KB')
  })

  it('fmtBytes handles zero', () => {
    const result = fmtBytes(0)
    expect(result).toContain('0')
    expect(result).toContain('B')
  })

  it('fmtBytes handles negative values', () => {
    const result = fmtBytes(-1024)
    expect(result).toContain('-')
    expect(result).toContain('KB')
  })

  it('Color palette C is defined', () => {
    expect(C.TEXT_PRIMARY).toBeDefined()
    expect(C.GREEN5).toBeDefined()
    expect(Array.isArray(C.BLUE)).toBe(true)
    expect(C.BLUE.length).toBe(3)
  })
})

describe('colorStdout (NO_COLOR convention)', () => {
  let prevNoColor: string | undefined
  let prevStdoutIsTty: boolean | undefined

  beforeEach(() => {
    prevNoColor = process.env['NO_COLOR']
    prevStdoutIsTty = process.stdout.isTTY
  })

  afterEach(() => {
    if (prevNoColor === undefined) {
      delete process.env['NO_COLOR']
    } else {
      process.env['NO_COLOR'] = prevNoColor
    }
    Object.defineProperty(process.stdout, 'isTTY', { value: prevStdoutIsTty, configurable: true })
  })

  it('returns false on a real TTY when NO_COLOR is set (regression: callers reimplemented a bare isTTY check that ignored this)', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
    process.env['NO_COLOR'] = '1'

    expect(colorStdout()).toBe(false)
  })

  it('returns true on a real TTY when NO_COLOR is unset', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
    delete process.env['NO_COLOR']

    expect(colorStdout()).toBe(true)
  })

  it('returns false when not a TTY, regardless of NO_COLOR', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
    delete process.env['NO_COLOR']

    expect(colorStdout()).toBe(false)
  })
})

describe('Stats rendering', () => {
  let minimalStats: StatsData

  beforeEach(() => {
    const totals: TotalStats = {
      events: 100,
      bytes: 50000,
      tokens: 5000,
      events_delta: 10,
      bytes_delta: 5,
      tokens_delta: 8,
      sparklines: {
        events: [0.2, 0.4, 0.6, 0.8],
        bytes: [0.1, 0.3, 0.5, 0.9],
        tokens: [0.15, 0.35, 0.55, 0.85],
      },
    }

    minimalStats = {
      period_start: new Date('2024-01-01'),
      period_end: new Date('2024-01-31'),
      totals,
      by_kind: [
        { kind: 'Read', bytes: 30000, tokens: 3000, events: 60 },
        { kind: 'image_shrink', bytes: 15000, tokens: 1500, events: 30, bytes_mode_only: true },
      ],
      by_day: [
        { date: '2024-01-31', bytes: 10000, tokens: 1000, events: 20 },
        { date: '2024-01-30', bytes: 8000, tokens: 800, events: 18 },
      ],
      by_project: [
        { project: 'ProjectA', hash: 'abc123', path: '/path/to/a', bytes: 40000, tokens: 4000, events: 80 },
      ],
      by_source: [
        { source: 'read', bytes: 30000, tokens: 3000, events: 60 },
        { source: 'image', bytes: 15000, tokens: 1500, events: 30 },
      ],
      by_command: [{ command: 'read', bytes: 30000, tokens: 3000, events: 60 }],
      version: '1.0.0',
      window_label: 'last 30 days',
    }
  })

  it('renderStats produces a non-empty string', () => {
    const result = renderStats(minimalStats)
    expect(typeof result).toBe('string')
    expect(result.length).toBeGreaterThan(0)
  })

  it('renderStats includes header with version', () => {
    const result = renderStats(minimalStats)
    expect(result).toContain('token-goat')
    expect(result).toContain('1.0.0')
    expect(result).toContain('last 30 days')
  })

  it('renderStats includes KPI section with event count', () => {
    const result = renderStats(minimalStats)
    expect(result).toContain('events')
    expect(result).toContain('100')
  })

  it('renderStats includes by-kind section', () => {
    const result = renderStats(minimalStats)
    expect(result).toContain('By kind')
    expect(result).toContain('Read')
    expect(result).toContain('image_shrink')
  })

  it('renderStats includes by-source section', () => {
    const result = renderStats(minimalStats)
    expect(result).toContain('By source')
    expect(result).toContain('read')
    expect(result).toContain('image')
  })

  it('renderStats includes by-command section', () => {
    const result = renderStats(minimalStats)
    expect(result).toContain('By command')
  })

  it('renderStats includes by-day section', () => {
    const result = renderStats(minimalStats)
    expect(result).toContain('By day')
    expect(result).toContain('2024-01-31')
  })

  it('renderStats sorts by-day section by ordinal date comparison without calling localeCompare (deterministic across locales/ICU builds)', () => {
    const spy = vi.spyOn(String.prototype, 'localeCompare')
    const stats = {
      ...minimalStats,
      by_day: [
        { date: '2024-01-05', bytes: 1000, tokens: 100, events: 2 },
        { date: '2024-01-31', bytes: 2000, tokens: 200, events: 3 },
        { date: '2024-01-20', bytes: 3000, tokens: 300, events: 4 },
      ],
    }
    const result = renderStats(stats)
    const byDaySection = result.split('Insights')[0]
    const dayLines = byDaySection.split('\n').filter((l) => /2024-01-(05|20|31)/.test(l))
    const dates = dayLines.map((l) => (/2024-01-\d{2}/.exec(l) as RegExpExecArray)[0])
    expect(dates).toEqual(['2024-01-31', '2024-01-20', '2024-01-05'])
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('renderStats includes by-project section', () => {
    const result = renderStats(minimalStats)
    expect(result).toContain('By project')
    expect(result).toContain('ProjectA')
    expect(result).toContain('abc123')
  })

  it('renderStats includes insights section', () => {
    const result = renderStats(minimalStats)
    expect(result).toContain('Insights')
  })

  it('renderStats with { short: true } includes the header and KPI section', () => {
    const result = renderStats(minimalStats, { short: true })
    expect(result).toContain('token-goat')
    expect(result).toContain('1.0.0')
    expect(result).toContain('last 30 days')
    expect(result).toContain('events')
    expect(result).toContain('100')
  })

  it('renderStats with { short: true } omits the by-* and insights sections', () => {
    const result = renderStats(minimalStats, { short: true })
    expect(result).not.toContain('By kind')
    expect(result).not.toContain('By source')
    expect(result).not.toContain('By command')
    expect(result).not.toContain('By day')
    expect(result).not.toContain('By project')
    expect(result).not.toContain('Insights')
  })

  it('renderStats with { short: true } includes a hint pointing at --full', () => {
    const result = renderStats(minimalStats, { short: true })
    expect(result).toContain('Run `token-goat stats --full`')
  })

  it('renderStats handles empty by_kind gracefully', () => {
    const stats = { ...minimalStats, by_kind: [] }
    const result = renderStats(stats)
    expect(result).not.toContain('By kind')
  })

  it('renderStats handles empty by_day gracefully', () => {
    const stats = { ...minimalStats, by_day: [] }
    const result = renderStats(stats)
    expect(result).not.toContain('By day')
  })

  it('renderStats handles empty by_project gracefully', () => {
    const stats = { ...minimalStats, by_project: [] }
    const result = renderStats(stats)
    expect(result).not.toContain('By project')
  })

  it('renderStats handles missing by_source gracefully', () => {
    const stats = { ...minimalStats }
    delete stats.by_source
    const result = renderStats(stats)
    expect(result).not.toContain('By source')
  })

  it('renderStats handles missing by_command gracefully', () => {
    const stats = { ...minimalStats }
    delete stats.by_command
    const result = renderStats(stats)
    expect(result).not.toContain('By command')
  })

  it('renderStats flags hints fired with zero direct command invocations', () => {
    const stats = {
      ...minimalStats,
      by_command: [],
      by_source: [{ source: 'hint', bytes: 9200000, tokens: 2423072, events: 723 }],
      hints_ignored: 41,
    }
    const result = renderStats(stats)
    expect(result).toContain('0 direct commands')
    expect(result).toContain('41')
    expect(result).toContain('hints ignored')
  })

  it('renderStats stays silent about hints when direct commands were used', () => {
    const stats = {
      ...minimalStats,
      by_source: [
        { source: 'hint', bytes: 9200000, tokens: 2423072, events: 723 },
        { source: 'read', bytes: 30000, tokens: 3000, events: 60 },
      ],
    }
    const result = renderStats(stats)
    expect(result).not.toContain('hints fired but not acted on')
  })

  it('renderStats does not flag hints when by_source has no hint entries at all', () => {
    const stats = { ...minimalStats, by_command: [] }
    const result = renderStats(stats)
    expect(result).not.toContain('hints fired but not acted on')
  })

  it('renderStats handles zero deltas', () => {
    const stats = { ...minimalStats }
    stats.totals.events_delta = null
    stats.totals.bytes_delta = 0
    stats.totals.tokens_delta = undefined
    const result = renderStats(stats)
    expect(result).toContain('events')
  })

  it('renderStats handles large numbers with proper formatting', () => {
    const stats = { ...minimalStats }
    stats.totals.bytes = 1_000_000_000
    stats.totals.tokens = 1_000_000
    const result = renderStats(stats)
    expect(result).toContain('GB')
    expect(result).toContain('Mt')
  })

  it('renderStats handles negative bytes (overhead)', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'session_hint', bytes: 5000, tokens: 500, events: 10 },
      { kind: 'session_hint_overhead', bytes: -1000, tokens: -100, events: 5 },
    ]
    const result = renderStats(stats)
    expect(result).toContain('session_hint')
  })

  it('renderStats handles bytes_mode_only kinds', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'image_shrink', bytes: 5000, tokens: 500, events: 10, bytes_mode_only: true },
    ]
    const result = renderStats(stats)
    expect(result).toContain('image_shrink')
  })

  it('renderStats includes sparklines when provided', () => {
    const result = renderStats(minimalStats)
    expect(result.includes('▁') || result.includes('▂') || result.includes('█')).toBe(true)
  })

  it('renderStats handles missing sparklines', () => {
    const stats = { ...minimalStats }
    stats.totals.sparklines = null
    const result = renderStats(stats)
    expect(result).toContain('token-goat')
  })

  it('renderStats output is not empty for complete stats', () => {
    const result = renderStats(minimalStats)
    const lines = result.split('\n').filter((l) => l.trim().length > 0)
    expect(lines.length).toBeGreaterThan(20)
  })

  it('renderStats handles missing version', () => {
    const stats = { ...minimalStats, version: undefined }
    const result = renderStats(stats)
    expect(result).toContain('token-goat')
  })

  it('renderStats handles missing window_label', () => {
    const stats = { ...minimalStats, window_label: undefined }
    const result = renderStats(stats)
    expect(result).toContain('token-goat')
  })

  it('setStatsMessages customizes insight messages', () => {
    setStatsMessages({
      bytesModeOnlyNote: 'custom note',
      sessionHintSplitNote: 'custom split',
      insights: {
        biggestSaver: 'Top saver: ',
        mostActive: 'Most busy: ',
        tokenLeader: 'Token hero: ',
      },
    })

    const stats = { ...minimalStats }
    const result = renderStats(stats)
    expect(result.includes('custom note') || result.includes('custom split')).toBe(true)

    // Reset to default
    setStatsMessages({
      bytesModeOnlyNote: 'tracks bytes, not vision tokens',
      sessionHintSplitNote:
        'session_hint shows realized savings; session_hint_overhead shows injected hint cost',
      insights: {
        biggestSaver: 'Biggest saver  ',
        mostActive: 'Most active    ',
        tokenLeader: 'Token leader   ',
      },
    })
  })

  it('never names a kind that saved nothing as the biggest saver or the token leader', () => {
    // compact_summary is the first kind deliberately recorded at (0, 0) forever: it measures how large a compaction summary was, and that summary was written whether or not token-goat was watching. Ranking it as a saver would put "Biggest saver compact_summary -- 0.0%" in front of the user, which reads as a finding rather than as an empty ranking.
    const stats = { ...minimalStats }
    stats.by_kind = [{ kind: 'compact_summary', bytes: 0, tokens: 0, events: 2 }]
    const result = renderStats(stats)
    expect(result).not.toContain('Biggest saver')
    expect(result).not.toContain('Token leader')
  })

  it('still names the biggest saver when a real saver sits alongside a zero-savings measurement', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'compact_summary', bytes: 0, tokens: 0, events: 9 },
      { kind: 'read_replacement', bytes: 4000, tokens: 900, events: 2 },
    ]
    const result = renderStats(stats)
    expect(result).toContain('Biggest saver')
    expect(result).toContain('Token leader')
    // The measurement has more events than the saver, so a ranking that fell back to event count -- or that simply took the first row -- would still name it here.
    expect(result).not.toMatch(/Biggest saver\s+\S*compact_summary/)
  })

  it('renderStats with multiple kinds grouped correctly', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'read_replacement', bytes: 10000, tokens: 1000, events: 20 },
      { kind: 'image_shrink', bytes: 5000, tokens: 0, events: 10, bytes_mode_only: true },
      { kind: 'session_hint', bytes: 3000, tokens: 300, events: 15 },
      { kind: 'bash_compress:pytest', bytes: 2000, tokens: 200, events: 5 },
    ]
    const result = renderStats(stats)
    expect(result).toContain('Read savings')
    expect(result).toContain('Images')
    expect(result).toContain('Hints')
    expect(result).toContain('Bash')
  })

  it('groups the remaining live SOURCE_IMAGE/SOURCE_HINT/SOURCE_WEB/SOURCE_SKILL kinds under their existing sibling groups, not Other (regression: image_shrink_cache_hit, image_ocr, session_hint_suppressed, structured_file_hint, glob_dedup_hint, write_rewrite_hint, websearch_dedup_hint, large_file_hint_followed, large_file_hint_ignored, web_fetch, injection_detected, skill_load, and skill_oversized_first_load were all registered in stats.ts KIND_TO_SOURCE but missing from _KIND_GROUPS -- secret_redacted is deliberately excluded, see tests/disk_cache.test.ts)', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'image_shrink_cache_hit', bytes: 100, tokens: 10, events: 1 },
      { kind: 'image_ocr', bytes: 100, tokens: 10, events: 1 },
      { kind: 'session_hint_suppressed', bytes: 100, tokens: 10, events: 1 },
      { kind: 'structured_file_hint', bytes: 100, tokens: 10, events: 1 },
      { kind: 'glob_dedup_hint', bytes: 100, tokens: 10, events: 1 },
      { kind: 'write_rewrite_hint', bytes: 100, tokens: 10, events: 1 },
      { kind: 'websearch_dedup_hint', bytes: 100, tokens: 10, events: 1 },
      { kind: 'large_file_hint_followed', bytes: 100, tokens: 10, events: 1 },
      { kind: 'large_file_hint_ignored', bytes: 100, tokens: 10, events: 1 },
      { kind: 'web_fetch', bytes: 100, tokens: 10, events: 1 },
      { kind: 'injection_detected', bytes: 100, tokens: 10, events: 1 },
      { kind: 'skill_load', bytes: 100, tokens: 10, events: 1 },
      { kind: 'skill_oversized_first_load', bytes: 100, tokens: 10, events: 1 },
    ]
    const result = renderStats(stats)
    const byKindBlock = result.split('By kind')[1]?.split('By source')[0] ?? ''
    for (const kind of stats.by_kind) {
      // The name column truncates long kind names with an ellipsis, so only assert on a length-safe prefix rather than the full (possibly-truncated) literal name.
      expect(byKindBlock).toContain(kind.kind.slice(0, 10))
    }
    expect(byKindBlock).not.toContain('Other')
  })

  it('groups the webfetch: prefixed kind under Web, not Other (regression: only bash_compress: had a prefix special case in _kindGroupLabel)', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      // Companion literal Web kind. web_fetch, not the former web_dedup_hint: that name was one of the twenty-nine Python-port leftovers the renderer grouped but stats.ts never registered, so it now lands under Other and would fail this assertion for a reason that has nothing to do with the webfetch: prefix under test.
      { kind: 'web_fetch', bytes: 10000, tokens: 1000, events: 20 },
      { kind: 'webfetch:recall', bytes: 4000, tokens: 400, events: 8 },
    ]
    const result = renderStats(stats)
    const byKindBlock = result.split('By kind')[1]?.split('By source')[0] ?? ''
    expect(byKindBlock).toContain('webfetch:recall')
    expect(byKindBlock).not.toContain('Other')
  })

  it('groups the mcp: prefixed kinds under MCP, not Other (regression: hooks_mcp.ts recorded no savings at all, so mcp:compress/mcp:recall had no _kindGroupLabel branch when they started being recorded)', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'mcp:compress', bytes: 12000, tokens: 3000, events: 6 },
      { kind: 'mcp:recall', bytes: 4000, tokens: 1000, events: 2 },
    ]
    const result = renderStats(stats)
    const byKindBlock = result.split('By kind')[1]?.split('By source')[0] ?? ''
    expect(byKindBlock).toContain('mcp:compress')
    expect(byKindBlock).toContain('mcp:recall')
    expect(byKindBlock).toContain('MCP')
    expect(byKindBlock).not.toContain('Other')
  })

  it('groups read_count_deny under Hints, not Other (regression: it is SOURCE_HINT and recorded alongside session_hint but was missing from _KIND_GROUPS)', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'session_hint', bytes: 10000, tokens: 1000, events: 20 },
      { kind: 'read_count_deny', bytes: 4000, tokens: 400, events: 8 },
    ]
    const result = renderStats(stats)
    const byKindBlock = result.split('By kind')[1]?.split('By source')[0] ?? ''
    expect(byKindBlock).toContain('read_count_deny')
    expect(byKindBlock).not.toContain('Other')
  })

  it('groups imports, changed_lookup, and dep_docs kinds under Read savings, not Other (regression: all three were missing from _KIND_GROUPS)', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'read_replacement', bytes: 10000, tokens: 1000, events: 20 },
      { kind: 'imports', bytes: 4000, tokens: 400, events: 8 },
      { kind: 'changed_lookup', bytes: 3000, tokens: 300, events: 6 },
      { kind: 'dep_docs', bytes: 2000, tokens: 200, events: 4 },
    ]
    const result = renderStats(stats)
    const byKindBlock = result.split('By kind')[1]?.split('By source')[0] ?? ''
    expect(byKindBlock).toContain('imports')
    expect(byKindBlock).toContain('changed_lookup')
    expect(byKindBlock).toContain('dep_docs')
    // If any kind had fallen through to 'Other', a second group header would appear.
    expect(byKindBlock).not.toContain('Other')
  })

  it('groups the document/structured read kinds, the SOURCE_CONTENT kinds and the four unbranched prefixes under real headings, not Other (regression: brief_view and 57 sibling registered kinds, plus the gdrive:/skill_compact:/bashoutput:/taskoutput: prefixes, had no _KIND_GROUPS membership and no prefix branch, so `stats --full` printed the whole family under "Other")', () => {
    const stats = { ...minimalStats }
    stats.by_kind = [
      { kind: 'brief_view', bytes: 9000, tokens: 900, events: 9 },
      { kind: 'pdf_extract', bytes: 8000, tokens: 800, events: 8 },
      { kind: 'evidence_cache_hit', bytes: 7000, tokens: 700, events: 7 },
      { kind: 'content_compress', bytes: 6000, tokens: 600, events: 6 },
      { kind: 'taskoutput:recall', bytes: 5000, tokens: 500, events: 5 },
      { kind: 'gdrive:doc', bytes: 4000, tokens: 400, events: 4 },
      { kind: 'bashoutput:tail', bytes: 3000, tokens: 300, events: 3 },
      { kind: 'skill_compact:body', bytes: 2000, tokens: 200, events: 2 },
    ]
    const result = renderStats(stats)
    const byKindBlock = result.split('By kind')[1]?.split('By source')[0] ?? ''
    // eslint-disable-next-line no-control-regex
    const plain = byKindBlock.replace(/\x1b\[[0-9;]*m/g, '')
    const headings = ['Read savings', 'Lookups', 'Images', 'Hints', 'Bash', 'Web', 'MCP', 'Compact / Skills', 'Content', 'Other']
    // Each row is grouped by walking the rendered block: a line whose only content is a known heading opens a group, every later line naming one of the seeded kinds belongs to it. The expectation below is derived from stats.ts's KIND_TO_SOURCE for each seeded kind, not from _KIND_GROUPS.
    const seeded = stats.by_kind.map((k) => k.kind)
    const grouped: Array<[string, string]> = []
    let current = ''
    for (const line of plain.split('\n')) {
      const trimmed = line.trim()
      if (headings.includes(trimmed)) {
        current = trimmed
        continue
      }
      for (const kind of seeded) {
        if (trimmed.startsWith(kind)) {
          grouped.push([kind, current])
        }
      }
    }
    expect(grouped).toEqual([
      ['brief_view', 'Read savings'],
      ['pdf_extract', 'Read savings'],
      ['evidence_cache_hit', 'Hints'],
      ['bashoutput:tail', 'Bash'],
      ['gdrive:doc', 'Web'],
      ['skill_compact:body', 'Compact / Skills'],
      ['content_compress', 'Content'],
      ['taskoutput:recall', 'Content'],
    ])
    expect(plain, 'no seeded kind should reach the Other heading').not.toContain('Other')
  })

  it('renderStats handles project with path stripping', () => {
    const stats = { ...minimalStats }
    stats.by_project = [
      {
        project: 'TestProject',
        hash: 'def456',
        path: 'C:\\Users\\test\\Projects\\myapp',
        bytes: 25000,
        tokens: 2500,
        events: 50,
      },
    ]
    const result = renderStats(stats)
    expect(result).toContain('TestProject')
    expect(result).toContain('def456')
  })

  it('renderStats "By kind" table does not silently drop kinds unmapped to any _KIND_GROUPS bucket', () => {
    const stats = { ...minimalStats }
    // 'mystery_new_kind' is not a member of any group in _KIND_GROUPS, so _kindGroupLabel() falls back to 'Other' for it. It is also responsible for the majority of bytes/tokens, so Insights will name it as the biggest saver -- the By-kind table must not contradict that by omitting it entirely.
    stats.by_kind = [
      { kind: 'mystery_new_kind', bytes: 40000, tokens: 4000, events: 50 },
      { kind: 'read_replacement', bytes: 10000, tokens: 1000, events: 20 },
    ]
    const result = renderStats(stats)
    const byKindBlock = result.split('By kind')[1]?.split('By source')[0] ?? ''
    expect(byKindBlock).toContain('mystery_new_kind')
    expect(byKindBlock).toContain('Other')
    // Insights should still name it as the biggest saver -- both sections must agree.
    const insightsBlock = result.split('Insights')[1] ?? ''
    expect(insightsBlock).toContain('mystery_new_kind')
  })

  it('renderByProjectSection percentages use the grand total, not the sum of displayed rows', () => {
    const stats = { ...minimalStats }
    // Grand total across the whole period is far larger than what these 3 displayed (top-N filtered) projects sum to -- each is truly worth 10% of the grand total, but naively summing just the displayed rows would make each look like 33.3%.
    stats.totals = { ...stats.totals, bytes: 100000, tokens: 10000 }
    stats.by_project = [
      { project: 'ProjectA', hash: 'aaa111', path: '/a', bytes: 10000, tokens: 1000, events: 10 },
      { project: 'ProjectB', hash: 'bbb222', path: '/b', bytes: 10000, tokens: 1000, events: 10 },
      { project: 'ProjectC', hash: 'ccc333', path: '/c', bytes: 10000, tokens: 1000, events: 10 },
    ]
    const result = renderStats(stats)
    const byProjectBlock = result.split('By project')[1]?.split('Insights')[0] ?? ''
    expect(byProjectBlock).toContain('10.0%')
    expect(byProjectBlock).not.toContain('33.3%')
  })
})

describe('Edge cases', () => {
  it('handles stats with zero totals', () => {
    const stats: StatsData = {
      period_start: new Date('2024-01-01'),
      period_end: new Date('2024-01-02'),
      totals: { events: 0, bytes: 0, tokens: 0 },
      by_kind: [],
      by_day: [],
      by_project: [],
    }
    const result = renderStats(stats)
    expect(result).toContain('token-goat')
  })

  it('handles very long project names', () => {
    const longName = 'very-long-project-name-that-exceeds-normal-display-width'
    const stats: StatsData = {
      period_start: new Date('2024-01-01'),
      period_end: new Date('2024-01-02'),
      totals: { events: 10, bytes: 1000, tokens: 100 },
      by_kind: [],
      by_day: [],
      by_project: [
        {
          project: longName,
          hash: 'hash',
          path: '/path',
          bytes: 1000,
          tokens: 100,
          events: 10,
        },
      ],
    }
    const result = renderStats(stats)
    expect(result).toContain('…')
  })

  it('stripAnsiEscapes handles multiple escape sequences', () => {
    const colored = `${fg(255, 0, 0)}red${RESET}${fg(0, 255, 0)}green${RESET}${fg(0, 0, 255)}blue${RESET}`
    expect(stripAnsiEscapes(colored)).toBe('redgreenblue')
  })

  it('padL and padR preserve ANSI codes', () => {
    const colored = `${fg(255, 0, 0)}text${RESET}`
    const padded = padL(colored, 20)
    expect(vlen(padded)).toBe(20)
    expect(padded).toContain('\x1b[')
  })
})
