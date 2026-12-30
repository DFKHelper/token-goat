/** Unit tests for cache / history commands (D1) and session / cost commands (D2). listBlobs is mutation-verified in D1 (see end of file). buildResumePacket cap is mutation-verified in D2 (see end of file). Command handlers are tested by driving them against a real isolated TOKEN_GOAT_HOME, with output captured via process.stdout mocking. Real-bundle integration is covered by tests/command_matrix_e2e.*.test.ts. */

import { tempConfigPath } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Redirects configPath() to a per-test-file temp file so the cache-audit large_file_skip_kb tests below can saveConfig() without touching the real per-worker DATA_DIR/config.toml that other tests in this file (and other files sharing this worker) implicitly depend on. Mirrors tests/hooks_grep.test.ts/hooks_bash.test.ts's pattern. Confirmed necessary: writing through the shared config.toml here broke cmdCompactHint's "reflects the real session tier" test further down this same file, even mutating only one unrelated field.
//
// dataDir() is redirected the same way, but per-TEST (not per-file, reassigned in beforeEach below) to a fresh subdirectory of that test's own tmpHome -- unlike TOKEN_GOAT_HOME (read live from process.env on every call), DATA_DIR is cached once at module load (see constants.ts's own doc comment on _resetDataDirCacheForTesting), so tests/setup/isolate-home.ts pins it to the SAME real directory for every test file sharing this Vitest worker. Any test in this file that writes real fixture files under dataDir()-derived paths (e.g. webCacheDir() in webfetch.ts, exercised by cmdCleanCache/cmdPruneCache's stale-.tmp-download sweep below) would otherwise write into that shared worker-wide directory instead of an isolated one -- confirmed to destabilize an unrelated test elsewhere in this exact file under full-suite load before this mock existed (see the cmdPruneCache stale-download test's own regression comment below).
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, dataDir: () => _testDataDir }
})

const _testConfigPath = tempConfigPath('tg-cache-session-commands-config-test.toml')
let _testDataDir: string

import { blobPath, listBlobs, storeBlob } from '../src/disk_cache.js'
import { BASH_OUTPUT_SUBDIR } from '../src/bash_output_cache.js'
import { WEB_OUTPUT_SUBDIR } from '../src/web_cache.js'
import { SESSIONS_SUBDIR } from '../src/session_store.js'
import { cmdBashHistory, cmdWebHistory, cmdMcpHistory, cmdCleanCache, cmdPruneCache, cmdCacheAudit, cmdResume, cmdCompactHint, cmdSessionSummary, cmdCost, cmdBaseline } from '../src/cache_session_commands.js'
import { dataDir } from '../src/constants.js'
import { buildResumePacket, MAX_RESUME_CHARS } from '../src/resume.js'
import { loadConfig, saveConfig, invalidateConfigCache } from '../src/config.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let tmpHome: string
let prevHome: string | undefined
let prevHarnessOverride: string | undefined
let stdoutLines: string[]
let writeSpy: WriteSpy
let consoleLogSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cmd-cache-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  // See the vi.mock('../src/constants.js', ...) comment above: a subdirectory of this test's own fresh tmpHome, so it's cleaned up by the existing tmpHome rmSync in afterEach with no separate teardown needed.
  _testDataDir = path.join(tmpHome, 'data-dir')
  // Pin harness detection so getContextPressure's fillFraction (scaled by the per-harness auto-trigger multiplier) doesn't depend on the ambient environment this suite happens to run in.
  prevHarnessOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'generic'
  stdoutLines = []
  writeSpy = spyOnWrite(process.stdout, stdoutLines)
  // Some command paths (e.g. renderShortStats's zero-events branch) emit via console.log rather than process.stdout.write directly; Vitest's worker pool intercepts console.* separately from process.stdout, so capturedOutput() would silently miss that text without this second spy.
  consoleLogSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdoutLines.push(args.map((a) => String(a)).join(' ') + '\n')
  })
})

afterEach(() => {
  writeSpy.mockRestore()
  consoleLogSpy.mockRestore()
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  if (prevHarnessOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = prevHarnessOverride
  try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch {
    // best-effort cleanup
  }
  invalidateConfigCache()
  try { fs.unlinkSync(_testConfigPath) } catch {
    // ok -- may not exist
  }
})

function capturedOutput(): string {
  return stdoutLines.join('')
}

// ── listBlobs ─────────────────────────────────────────────────────────────────

describe('listBlobs', () => {
  it('returns [] for a missing subdir (fail-soft)', () => {
    expect(listBlobs('no_such_subdir')).toEqual([])
  })

  it('returns all stored blobs with id, mtime, and value', () => {
    storeBlob('test_sub', 'aaa', { x: 1 })
    storeBlob('test_sub', 'bbb', { x: 2 })
    const results = listBlobs('test_sub')
    expect(results).toHaveLength(2)
    const ids = results.map((r) => r.id).sort()
    expect(ids).toEqual(['aaa', 'bbb'])
    for (const r of results) {
      expect(typeof r.mtime).toBe('number')
      expect(r.mtime).toBeGreaterThan(0)
      expect(r.value).not.toBeNull()
    }
  })

  it('skips non-json files in the subdir', () => {
    storeBlob('test_sub', 'valid', { ok: true })
    const dir = path.join(tmpHome, 'test_sub')
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'not a blob')
    fs.writeFileSync(path.join(dir, 'also.log'), 'log')
    const results = listBlobs('test_sub')
    expect(results).toHaveLength(1)
    expect(results[0]!.id).toBe('valid')
  })

  it('skips blobs whose JSON is null', () => {
    storeBlob('test_sub', 'good', { v: 1 })
    const dir = path.join(tmpHome, 'test_sub')
    fs.writeFileSync(path.join(dir, 'broken.json'), '{invalid json}')
    const results = listBlobs('test_sub')
    const ids = results.map((r) => r.id)
    expect(ids).toContain('good')
    expect(ids).not.toContain('broken')
  })

  it('returns [] on a top-level readdirSync error (fail-soft)', () => {
    // Write a file where the subdir is expected, so readdirSync throws ENOTDIR.
    const badPath = path.join(tmpHome, 'bad_sub')
    fs.writeFileSync(badPath, 'not a dir')
    expect(listBlobs('bad_sub')).toEqual([])
  })
})

// ── bash-history ──────────────────────────────────────────────────────────────

describe('cmdBashHistory', () => {
  it('prints empty message when no blobs exist', () => {
    cmdBashHistory({})
    expect(capturedOutput()).toContain('No bash output entries cached.')
  })

  it('prints a table row for each bash blob', () => {
    const entry = { id: 'abc123', command: 'ls -la', output: 'out', exitCode: 0, storedAt: Date.now(), sizeBytes: 3 }
    storeBlob(BASH_OUTPUT_SUBDIR, 'abc123', entry)
    cmdBashHistory({})
    const out = capturedOutput()
    expect(out).toContain('abc123')
    expect(out).toContain('ls -la')
    expect(out).toContain('0')
  })

  it('truncates commands longer than 80 chars in table output', () => {
    const longCmd = 'a'.repeat(100)
    const entry = { id: 'xyz', command: longCmd, output: '', exitCode: 0, storedAt: Date.now(), sizeBytes: 0 }
    storeBlob(BASH_OUTPUT_SUBDIR, 'xyz', entry)
    cmdBashHistory({})
    const out = capturedOutput()
    expect(out).toContain('...')
    expect(out).not.toContain(longCmd)
  })

  it('emits JSON array when --json is set', () => {
    const entry = { id: 'j1', command: 'echo hi', output: 'hi', exitCode: 0, storedAt: Date.now(), sizeBytes: 2 }
    storeBlob(BASH_OUTPUT_SUBDIR, 'j1', entry)
    cmdBashHistory({ json: true })
    const parsed = JSON.parse(capturedOutput()) as unknown[]
    expect(Array.isArray(parsed)).toBe(true)
    expect(parsed).toHaveLength(1)
  })

  it('collapses a multi-line command onto one table row (regression: a heredoc/multi-line command\'s embedded newlines split the row across multiple printed lines, breaking the one-row-per-entry table structure)', () => {
    const multilineCommand = "cat <<'EOF'\nfoo\nEOF"
    const entry = { id: 'ml1', command: multilineCommand, output: 'foo\n', exitCode: 0, storedAt: Date.now(), sizeBytes: 3 }
    storeBlob(BASH_OUTPUT_SUBDIR, 'ml1', entry)
    cmdBashHistory({})
    const lines = capturedOutput().split('\n').filter((l) => l.trim().length > 0)
    // Header + exactly one row for the single stored entry — not split across extra lines.
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('ml1')
    expect(lines[1]).toContain('cat')
  })

  it('respects --limit', () => {
    for (let i = 0; i < 5; i++) {
      const e = { id: `id${i}`, command: `cmd${i}`, output: '', exitCode: 0, storedAt: Date.now() - i * 1000, sizeBytes: 0 }
      storeBlob(BASH_OUTPUT_SUBDIR, `id${i}`, e)
    }
    cmdBashHistory({ limit: '2' })
    const out = capturedOutput()
    const dataLines = out.split('\n').filter((l) => l.includes('cmd')).length
    expect(dataLines).toBe(2)
  })

  // Regression: a non-numeric --limit used to silently coerce to NaN (Number.parseInt('abc', 10) is NaN, and Math.max(1, NaN) is NaN, which .slice(0, NaN) treats as 0), so bash-history printed "No bash output entries cached." even when the cache held real entries, instead of failing loudly on the malformed flag.
  it('rejects a non-numeric --limit instead of silently reporting an empty cache', () => {
    const e = { id: 'real1', command: 'echo hi', output: '', exitCode: 0, storedAt: Date.now(), sizeBytes: 0 }
    storeBlob(BASH_OUTPUT_SUBDIR, 'real1', e)
    expect(() => cmdBashHistory({ limit: 'abc' })).toThrow('bash-history: --limit must be a positive number, got: "abc"')
  })

  // #232 regression: a bare Number.parseInt accepts trailing garbage ("30x" -> 30) and exponential notation ("1e3" -> 1) instead of rejecting them.
  it('rejects trailing garbage in --limit instead of silently truncating', () => {
    expect(() => cmdBashHistory({ limit: '30x' })).toThrow('bash-history: --limit must be a positive number, got: "30x"')
  })

  it('rejects exponential notation in --limit instead of silently truncating', () => {
    expect(() => cmdBashHistory({ limit: '1e3' })).toThrow('bash-history: --limit must be a positive number, got: "1e3"')
  })

  it('rejects a negative --limit instead of silently clamping to 1', () => {
    expect(() => cmdBashHistory({ limit: '-5' })).toThrow('bash-history: --limit must be a positive number, got: "-5"')
  })

  // --limit 0 is rejected outright rather than silently sliced to an empty result: a .slice(0, 0) would print "No bash output entries cached." even though entries genuinely exist (the blob stored below), a false-clean claim about the cache's contents. Matches runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation for the same failure mode.
  it('rejects --limit 0 instead of silently reporting an empty cache', () => {
    const e = { id: 'real1', command: 'echo hi', output: '', exitCode: 0, storedAt: Date.now(), sizeBytes: 0 }
    storeBlob(BASH_OUTPUT_SUBDIR, 'real1', e)
    expect(() => cmdBashHistory({ limit: '0' })).toThrow('bash-history: --limit must be a positive number, got: "0"')
  })
})

// ── web-history ───────────────────────────────────────────────────────────────

describe('cmdWebHistory', () => {
  it('prints empty message when no blobs exist', () => {
    cmdWebHistory({})
    expect(capturedOutput()).toContain('No web output entries cached.')
  })

  it('prints a table row with id, bytes, url for each web blob', () => {
    storeBlob(WEB_OUTPUT_SUBDIR, 'web1', { url: 'https://example.com', content: 'hello' })
    cmdWebHistory({})
    const out = capturedOutput()
    expect(out).toContain('web1')
    expect(out).toContain('https://example.com')
  })

  it('emits JSON array when --json is set', () => {
    storeBlob(WEB_OUTPUT_SUBDIR, 'wj1', { url: 'https://a.com', content: 'body' })
    cmdWebHistory({ json: true })
    const parsed = JSON.parse(capturedOutput()) as Array<{ id: string; url: string; bytes: number }>
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.url).toBe('https://a.com')
    expect(parsed[0]!.bytes).toBe(4)
  })

  it('respects --limit', () => {
    for (let i = 0; i < 4; i++) {
      storeBlob(WEB_OUTPUT_SUBDIR, `w${i}`, { url: `https://example.com/${i}`, content: 'x' })
    }
    cmdWebHistory({ limit: '2' })
    const out = capturedOutput()
    const rows = out.split('\n').filter((l) => l.includes('https://')).length
    expect(rows).toBe(2)
  })

  // Regression: same NaN-coercion bug as cmdBashHistory's --limit (see above) — a non-numeric --limit used to silently report an empty cache instead of failing loudly.
  it('rejects a non-numeric --limit instead of silently reporting an empty cache', () => {
    storeBlob(WEB_OUTPUT_SUBDIR, 'realweb1', { url: 'https://example.com', content: 'hello' })
    expect(() => cmdWebHistory({ limit: 'abc' })).toThrow('web-history: --limit must be a positive number, got: "abc"')
  })

  // #232 regression: same trailing-garbage / exponential-notation gap as cmdBashHistory's --limit (see above).
  it('rejects trailing garbage in --limit instead of silently truncating', () => {
    expect(() => cmdWebHistory({ limit: '30x' })).toThrow('web-history: --limit must be a positive number, got: "30x"')
  })

  it('rejects exponential notation in --limit instead of silently truncating', () => {
    expect(() => cmdWebHistory({ limit: '1e3' })).toThrow('web-history: --limit must be a positive number, got: "1e3"')
  })

  // --limit 0 is rejected outright rather than silently sliced to an empty result: a .slice(0, 0) would print "No web output entries cached." even though entries genuinely exist (the blob stored below), a false-clean claim about the cache's contents. Matches runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation for the same failure mode.
  it('rejects --limit 0 instead of silently reporting an empty cache', () => {
    storeBlob(WEB_OUTPUT_SUBDIR, 'realweb1', { url: 'https://example.com', content: 'hello' })
    expect(() => cmdWebHistory({ limit: '0' })).toThrow('web-history: --limit must be a positive number, got: "0"')
  })
})

// ── mcp-history ───────────────────────────────────────────────────────────────

describe('cmdMcpHistory', () => {
  it('prints empty message when no blobs exist', () => {
    cmdMcpHistory({})
    expect(capturedOutput()).toContain('No mcp output entries cached.')
  })

  it('respects --limit', () => {
    for (let i = 0; i < 5; i++) {
      const e = { command: `mcp:tool${i} preview`, storedAt: Date.now() - i * 1000, sizeBytes: 0 }
      storeBlob(BASH_OUTPUT_SUBDIR, `mcp_id${i}`, e)
    }
    cmdMcpHistory({ limit: '2' })
    const out = capturedOutput()
    const dataLines = out.split('\n').filter((l) => /tool\d/.test(l)).length
    expect(dataLines).toBe(2)
  })

  // Regression: cmdMcpHistory had its own bare Number.parseInt + Math.max(1, n) --limit handling instead of reusing requireNonNegativeStrictInt like cmdBashHistory/cmdWebHistory (see those describe blocks above), so it silently diverged from its siblings on the exact same command family: a non-numeric --limit parsed to NaN -> Math.max(1, NaN) is NaN -> .slice(0, NaN) treats as 0, instead of failing loudly on the malformed flag.
  it('rejects a non-numeric --limit instead of silently reporting an empty cache', () => {
    const e = { command: 'mcp:realtool preview', storedAt: Date.now(), sizeBytes: 0 }
    storeBlob(BASH_OUTPUT_SUBDIR, 'mcp_real1', e)
    expect(() => cmdMcpHistory({ limit: 'abc' })).toThrow('mcp-history: --limit must be a positive number, got: "abc"')
  })

  it('rejects trailing garbage in --limit instead of silently truncating', () => {
    expect(() => cmdMcpHistory({ limit: '30x' })).toThrow('mcp-history: --limit must be a positive number, got: "30x"')
  })

  it('rejects exponential notation in --limit instead of silently truncating', () => {
    expect(() => cmdMcpHistory({ limit: '1e3' })).toThrow('mcp-history: --limit must be a positive number, got: "1e3"')
  })

  // Regression: the old Math.max(1, n) silently clamped a negative --limit to 1 (still returning a row) instead of erroring, unlike cmdBashHistory/cmdWebHistory's --limit -5.
  it('rejects a negative --limit instead of silently clamping to 1', () => {
    expect(() => cmdMcpHistory({ limit: '-5' })).toThrow('mcp-history: --limit must be a positive number, got: "-5"')
  })

  // --limit 0 is rejected outright rather than silently sliced to an empty result: a .slice(0, 0) would print "No mcp output entries cached." even though entries genuinely exist (the blob stored above), a false-clean claim about the cache's contents. Matches runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation for the same failure mode -- and now matches cmdBashHistory/cmdWebHistory, which share this same rejection via parseLimitOpt.
  it('rejects --limit 0 instead of silently reporting an empty cache', () => {
    const e = { command: 'mcp:realtool preview', storedAt: Date.now(), sizeBytes: 0 }
    storeBlob(BASH_OUTPUT_SUBDIR, 'mcp_real1', e)
    expect(() => cmdMcpHistory({ limit: '0', json: true })).toThrow('mcp-history: --limit must be a positive number, got: "0"')
  })
})

// ── clean-cache ───────────────────────────────────────────────────────────────

describe('cmdCleanCache', () => {
  it('reports 0 removed for all subdirs when cache is empty', () => {
    cmdCleanCache({})
    const out = capturedOutput()
    expect(out).toContain('total: 0 removed')
  })

  it('reports 0 removed in JSON mode for empty cache', () => {
    cmdCleanCache({ json: true })
    const parsed = JSON.parse(capturedOutput()) as { removed: Record<string, number>; total: number }
    expect(parsed.total).toBe(0)
    expect(typeof parsed.removed[BASH_OUTPUT_SUBDIR]).toBe('number')
    expect(typeof parsed.removed[WEB_OUTPUT_SUBDIR]).toBe('number')
    expect(typeof parsed.removed[SESSIONS_SUBDIR]).toBe('number')
  })

  it('removes expired blobs and counts them', () => {
    storeBlob(BASH_OUTPUT_SUBDIR, 'old', { x: 1 }, { maxCount: 1000 })
    const p = path.join(tmpHome, BASH_OUTPUT_SUBDIR, 'old.json')
    const past = new Date(Date.now() - 48 * 3600 * 1000)
    fs.utimesSync(p, past, past)
    cmdCleanCache({})
    const out = capturedOutput()
    expect(out).toContain(`${BASH_OUTPUT_SUBDIR}: removed 1`)
  })

  // Regression: cleanupStaleDownloads (webfetch.ts) -- which removes orphaned .tmp files left in webCacheDir() by a process killed mid-download -- was fully implemented and unit-tested but had zero production callers. clean-cache is the established "sweep every cache subdir" entrypoint; it never touched webCacheDir() at all before this wiring.
  it('also sweeps orphaned .tmp download files from the web fetch cache dir', () => {
    const staleTmp = path.join(dataDir(), 'web_cache', 'stale-download.jpg.tmp')
    fs.mkdirSync(path.dirname(staleTmp), { recursive: true })
    fs.writeFileSync(staleTmp, 'partial')
    // cleanupStaleDownloads only removes a .tmp file once it's old enough to be safely treated as abandoned (not an active in-progress download) -- backdate the mtime well past that threshold so this fixture actually is stale, matching its name.
    const staleTime = new Date(Date.now() - 15 * 60 * 1000)
    fs.utimesSync(staleTmp, staleTime, staleTime)
    try {
      cmdCleanCache({ json: true })
      const parsed = JSON.parse(capturedOutput()) as { removed: Record<string, number> }
      expect(parsed.removed['web_cache_tmp']).toBeGreaterThanOrEqual(1)
      expect(fs.existsSync(staleTmp)).toBe(false)
    } finally {
      try { fs.unlinkSync(staleTmp) } catch { /* already removed by the assertion above */ }
    }
  })
})

// HAND-DERIVED: counts follow from the files this test writes (205 fresh blobs against the old per-folder cap of 200, the worker's bash and web limit of 4096 and the sessions rule of age only), not from the implementation.
describe('cache cleaning keeps live sessions', () => {
  function fill(sub: string, n: number): void {
    for (let i = 0; i < n; i++) {
      storeBlob(sub, `s${String(i).padStart(3, '0')}`, { i }, { maxCount: 100_000 })
      const t = new Date(Date.now() - (n - i) * 1000)
      fs.utimesSync(path.join(tmpHome, sub, `s${String(i).padStart(3, '0')}.json`), t, t)
    }
  }
  const count = (sub: string): number => fs.readdirSync(path.join(tmpHome, sub)).filter((f) => f.endsWith('.json')).length

  it('clean-cache never cuts sessions by count', () => {
    fill(SESSIONS_SUBDIR, 205)
    cmdCleanCache({ json: true })
    const parsed = JSON.parse(capturedOutput()) as { removed: Record<string, number> }
    expect(parsed.removed[SESSIONS_SUBDIR]).toBe(0)
    expect(count(SESSIONS_SUBDIR)).toBe(205)
  })

  it('clean-cache keeps recallable output up to the worker limit instead of 200 files', () => {
    fill(BASH_OUTPUT_SUBDIR, 205)
    fill(WEB_OUTPUT_SUBDIR, 205)
    cmdCleanCache({ json: true })
    expect(count(BASH_OUTPUT_SUBDIR)).toBe(205)
    expect(count(WEB_OUTPUT_SUBDIR)).toBe(205)
  })

  it('prune-cache with a count cuts the output folders but never the sessions, and says so', () => {
    fill(SESSIONS_SUBDIR, 5)
    fill(BASH_OUTPUT_SUBDIR, 5)
    cmdPruneCache({ maxCount: '2' })
    expect(count(BASH_OUTPUT_SUBDIR)).toBe(2)
    expect(count(SESSIONS_SUBDIR)).toBe(5)
    expect(capturedOutput()).toContain('sessions: removed 0 (kept: sessions are never cut by count, only by age)')
  })

  it('prune-cache without a count follows the worker limits too', () => {
    fill(SESSIONS_SUBDIR, 205)
    fill(BASH_OUTPUT_SUBDIR, 205)
    cmdPruneCache({})
    expect(count(SESSIONS_SUBDIR)).toBe(205)
    expect(count(BASH_OUTPUT_SUBDIR)).toBe(205)
  })

  it('prune-cache reaches the background-run records too', () => {
    fill('bgrun_records', 5)
    cmdPruneCache({ maxCount: '2' })
    expect(count('bgrun_records')).toBe(2)
  })

  it('an age limit still removes old sessions', () => {
    fill(SESSIONS_SUBDIR, 3)
    const old = new Date(Date.now() - 48 * 3600 * 1000)
    fs.utimesSync(path.join(tmpHome, SESSIONS_SUBDIR, 's000.json'), old, old)
    cmdPruneCache({ maxAgeHours: '24' })
    expect(count(SESSIONS_SUBDIR)).toBe(2)
  })
})

// ── prune-cache ───────────────────────────────────────────────────────────────

describe('cmdPruneCache', () => {
  it('exits cleanly with 0 removed when cache is empty', () => {
    cmdPruneCache({ maxCount: '5' })
    expect(capturedOutput()).toContain('total:')
  })

  it('includes maxCount and maxAgeMs in JSON output', () => {
    cmdPruneCache({ maxCount: '3', maxAgeHours: '2', json: true })
    const parsed = JSON.parse(capturedOutput()) as { maxCount: number; maxAgeMs: number }
    expect(parsed.maxCount).toBe(3)
    expect(parsed.maxAgeMs).toBeCloseTo(2 * 3600 * 1000, -3)
  })

  // Regression: cmdCleanCache wires cleanupStaleDownloads (see the matching cmdCleanCache test above) but that wiring was never mirrored onto this sibling command -- prune-cache is documented as "clean-cache but with caller-specified eviction bounds", so a stale .tmp download left behind after a killed webfetch was silently NOT swept by prune-cache while clean-cache did sweep it, an unexplained behavior divergence between the two. Uses this file's own per-test dataDir() mock (see the vi.mock comment at the top of this file) rather than the real per-worker dataDir() -- an earlier attempt at this exact fix, before that mock existed, reproducibly destabilized the unrelated cmdCost "No stats recorded yet" test elsewhere in this file under full-suite load by touching the real worker-shared directory.
  it('also sweeps orphaned .tmp download files from the web fetch cache dir, same as clean-cache', () => {
    const staleTmp = path.join(dataDir(), 'web_cache', 'stale-download.jpg.tmp')
    fs.mkdirSync(path.dirname(staleTmp), { recursive: true })
    fs.writeFileSync(staleTmp, 'partial')
    // cleanupStaleDownloads only removes a .tmp file once it's old enough to be safely treated as abandoned (not an active in-progress download) -- backdate the mtime well past that threshold so this fixture actually is stale, matching its name.
    const staleTime = new Date(Date.now() - 15 * 60 * 1000)
    fs.utimesSync(staleTmp, staleTime, staleTime)
    try {
      cmdPruneCache({ maxCount: '1000', json: true })
      const parsed = JSON.parse(capturedOutput()) as { removed: Record<string, number> }
      expect(parsed.removed['web_cache_tmp']).toBeGreaterThanOrEqual(1)
      expect(fs.existsSync(staleTmp)).toBe(false)
    } finally {
      try { fs.unlinkSync(staleTmp) } catch { /* already removed by the assertion above */ }
    }
  })

  it('evicts entries beyond maxCount across subdirs', () => {
    for (let i = 0; i < 4; i++) {
      storeBlob(BASH_OUTPUT_SUBDIR, `e${i}`, { i }, { maxCount: 1000 })
      const p = path.join(tmpHome, BASH_OUTPUT_SUBDIR, `e${i}.json`)
      const t = new Date(Date.now() - (4 - i) * 60_000)
      fs.utimesSync(p, t, t)
    }
    cmdPruneCache({ maxCount: '2', json: true })
    const parsed = JSON.parse(capturedOutput()) as { removed: Record<string, number> }
    expect((parsed.removed[BASH_OUTPUT_SUBDIR] ?? 0)).toBeGreaterThanOrEqual(2)
  })

  // M5 regression: a non-numeric --maxCount/--maxAgeHours used to silently coerce to NaN (Number.parseInt / parseFloat both return NaN, and Math.max(0, NaN) is NaN), so prune-cache would run with maxCount=NaN or maxAgeMs=NaN instead of failing loudly -- a NaN bound makes every count/age comparison in pruneBlobs false, silently pruning nothing while reporting success.
  it('rejects a non-numeric --maxCount instead of silently coercing to NaN', () => {
    expect(() => cmdPruneCache({ maxCount: 'abc' })).toThrow(/--maxCount must be a valid integer/)
  })

  it('rejects a non-numeric --maxAgeHours instead of silently coercing to NaN', () => {
    expect(() => cmdPruneCache({ maxAgeHours: 'abc' })).toThrow(/--maxAgeHours must be a valid number/)
  })

  it('rejects a non-numeric --maxCount even when --maxAgeHours is valid', () => {
    expect(() => cmdPruneCache({ maxCount: 'NaN', maxAgeHours: '2' })).toThrow(/--maxCount must be a valid integer/)
  })

  // #232 regression: Number.parseInt accepts trailing garbage ("5x" -> 5) and exponential notation ("1e3" -> 1) instead of rejecting them, and the old Math.max(0, parsed) clamp silently coerced a negative value to 0 (which evicts nearly the whole cache) instead of erroring -- exactly the wrong-direction failure mode for a destructive eviction bound.
  it('rejects trailing garbage in --maxCount instead of silently truncating', () => {
    expect(() => cmdPruneCache({ maxCount: '5x' })).toThrow(/--maxCount must be a valid integer/)
  })

  it('rejects exponential notation in --maxCount instead of silently truncating', () => {
    expect(() => cmdPruneCache({ maxCount: '1e3' })).toThrow(/--maxCount must be a valid integer/)
  })

  it('rejects a negative --maxCount instead of silently clamping to 0', () => {
    expect(() => cmdPruneCache({ maxCount: '-5' })).toThrow(/--maxCount must be a valid integer/)
  })
})

// ── cache-audit ───────────────────────────────────────────────────────────────

describe('cmdCacheAudit', () => {
  it('exits cleanly and prints findings', () => {
    cmdCacheAudit({})
    const out = capturedOutput()
    expect(out).toContain('cache-audit:')
    expect(out).toMatch(/\[ok {2}\]|\[WARN\]/)
  })

  it('emits JSON with findings array and issueCount', () => {
    cmdCacheAudit({ json: true })
    const parsed = JSON.parse(capturedOutput()) as { findings: Array<{ check: string; ok: boolean; detail: string }>; issueCount: number }
    expect(Array.isArray(parsed.findings)).toBe(true)
    expect(typeof parsed.issueCount).toBe('number')
    for (const f of parsed.findings) {
      expect(typeof f.check).toBe('string')
      expect(typeof f.ok).toBe('boolean')
      expect(typeof f.detail).toBe('string')
    }
  })

  it('flags TOKEN_GOAT_BASH_COMPRESS=0 as a cache issue', () => {
    const prev = process.env['TOKEN_GOAT_BASH_COMPRESS']
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    try {
      cmdCacheAudit({ json: true })
      const parsed = JSON.parse(capturedOutput()) as { findings: Array<{ check: string; ok: boolean }>; issueCount: number }
      const gate = parsed.findings.find((f) => f.check === 'env:TOKEN_GOAT_BASH_COMPRESS')
      expect(gate).toBeDefined()
      expect(gate!.ok).toBe(false)
      expect(parsed.issueCount).toBeGreaterThanOrEqual(1)
    } finally {
      if (prev === undefined) delete process.env['TOKEN_GOAT_BASH_COMPRESS']
      else process.env['TOKEN_GOAT_BASH_COMPRESS'] = prev
    }
  })

  // HAND-DERIVED: the spellings come from FALSY_ENV_VALUES in src/env.ts, which config.ts's envBool applies to the same keys, and the "still cached" wording from postBashHandler storing output before any opt-out check.
  it('reads TOKEN_GOAT_BASH_COMPRESS the way config does and says output is still cached', () => {
    const prev = process.env['TOKEN_GOAT_BASH_COMPRESS']
    const gateFor = (val: string): { ok: boolean; detail: string } => {
      process.env['TOKEN_GOAT_BASH_COMPRESS'] = val
      stdoutLines.length = 0
      cmdCacheAudit({ json: true })
      const parsed = JSON.parse(capturedOutput()) as { findings: Array<{ check: string; ok: boolean; detail: string }> }
      return parsed.findings.find((f) => f.check === 'env:TOKEN_GOAT_BASH_COMPRESS')!
    }
    try {
      for (const off of ['off', 'no', 'FALSE', ' 0 ']) expect(gateFor(off).ok).toBe(false)
      const zero = gateFor('0').detail
      expect(zero).toContain('disables bash output compression')
      expect(zero).toContain('still cached')
      expect(zero).not.toContain('caching and recall')
      expect(gateFor('1')).toMatchObject({ ok: true, detail: 'TOKEN_GOAT_BASH_COMPRESS=1 (feature enabled)' })
      expect(gateFor('')).toMatchObject({ ok: true })
      delete process.env['TOKEN_GOAT_BASH_COMPRESS']
      stdoutLines.length = 0
      cmdCacheAudit({ json: true })
      const unset = (JSON.parse(capturedOutput()) as { findings: Array<{ check: string; ok: boolean; detail: string }> }).findings.find((f) => f.check === 'env:TOKEN_GOAT_BASH_COMPRESS')
      expect(unset).toMatchObject({ ok: true, detail: 'TOKEN_GOAT_BASH_COMPRESS unset (feature enabled by default)' })
    } finally {
      if (prev === undefined) delete process.env['TOKEN_GOAT_BASH_COMPRESS']
      else process.env['TOKEN_GOAT_BASH_COMPRESS'] = prev
    }
  })

  it('includes both hooks:user and hooks:project findings', () => {
    cmdCacheAudit({ json: true })
    const parsed = JSON.parse(capturedOutput()) as { findings: Array<{ check: string }> }
    const checks = parsed.findings.map((f) => f.check)
    expect(checks).toContain('hooks:user')
    expect(checks).toContain('hooks:project')
  })

  // Regression: a corrupted/misconfigured indexing.large_file_skip_kb (e.g. left at a tiny value from an aborted test run or stray manual `config set`) silently skips nearly every real source file from indexing, with no error anywhere -- exactly what happened to this repo's own live config.toml this session. cache-audit must surface it. Mutates only the one field being tested (structuredClone + restore, matching this session's established pattern in tests/hooks_session.test.ts/embed_sha_gate.test.ts) rather than writing a full defaultConfig() snapshot, which would clobber unrelated config state other tests in this shared-worker-DATA_DIR file depend on (confirmed: a blanket defaultConfig() write here broke cmdCompactHint's "reflects the real session tier" test further down the file).
  it('flags a suspiciously small indexing.large_file_skip_kb as an issue', () => {
    const originalSkipKb = loadConfig().indexing.large_file_skip_kb
    const cfg = structuredClone(loadConfig())
    cfg.indexing.large_file_skip_kb = 1
    saveConfig(cfg)
    invalidateConfigCache()
    try {
      cmdCacheAudit({ json: true })
      const parsed = JSON.parse(capturedOutput()) as { findings: Array<{ check: string; ok: boolean; detail: string }>; issueCount: number }
      const finding = parsed.findings.find((f) => f.check === 'indexing:large_file_skip_kb')
      expect(finding).toBeDefined()
      expect(finding!.ok).toBe(false)
      expect(finding!.detail).toContain('large_file_skip_kb=1')
      expect(parsed.issueCount).toBeGreaterThanOrEqual(1)
    } finally {
      const restoreCfg = structuredClone(loadConfig())
      restoreCfg.indexing.large_file_skip_kb = originalSkipKb
      saveConfig(restoreCfg)
      invalidateConfigCache()
    }
  })

  it('does not flag a healthy indexing.large_file_skip_kb', () => {
    const originalSkipKb = loadConfig().indexing.large_file_skip_kb
    const cfg = structuredClone(loadConfig())
    cfg.indexing.large_file_skip_kb = 2048
    saveConfig(cfg)
    invalidateConfigCache()
    try {
      cmdCacheAudit({ json: true })
      const parsed = JSON.parse(capturedOutput()) as { findings: Array<{ check: string; ok: boolean }> }
      const finding = parsed.findings.find((f) => f.check === 'indexing:large_file_skip_kb')
      expect(finding).toBeDefined()
      expect(finding!.ok).toBe(true)
    } finally {
      const restoreCfg = structuredClone(loadConfig())
      restoreCfg.indexing.large_file_skip_kb = originalSkipKb
      saveConfig(restoreCfg)
      invalidateConfigCache()
    }
  })
})

// ── listBlobs mutation-verify (regression anchor) ─────────────────────────────

describe('listBlobs mutation-verify anchor', () => {
  it('bash-history count drops to 0 when listBlobs returns nothing (simulates broken .json filter)', () => {
    // Store a real bash blob.
    storeBlob(BASH_OUTPUT_SUBDIR, 'mv1', { id: 'mv1', command: 'ls', output: 'out', exitCode: 0, storedAt: Date.now(), sizeBytes: 3 })
    // Confirm cmdBashHistory sees it (baseline: filter works).
    cmdBashHistory({ json: true })
    const before = JSON.parse(capturedOutput()) as unknown[]
    expect(before).toHaveLength(1)
    stdoutLines.length = 0 // capturedWrite's mock closes over this array by reference, so it must be mutated in place, not reassigned
    // Simulate what happens when the .json filter is broken: rename the blob to .json.BROKEN.
    const blobDir = path.join(tmpHome, BASH_OUTPUT_SUBDIR)
    const origPath = path.join(blobDir, 'mv1.json')
    const renamedPath = path.join(blobDir, 'mv1.json.BROKEN')
    fs.renameSync(origPath, renamedPath)
    // Now cmdBashHistory must report empty (no .json files).
    cmdBashHistory({ json: true })
    const after = JSON.parse(capturedOutput()) as unknown[]
    expect(after).toHaveLength(0)
    // Restore.
    fs.renameSync(renamedPath, origPath)
    // And confirm it is visible again.
    stdoutLines.length = 0
    cmdBashHistory({ json: true })
    const restored = JSON.parse(capturedOutput()) as unknown[]
    expect(restored).toHaveLength(1)
  })
})

// ── D2: resume ────────────────────────────────────────────────────────────────

describe('buildResumePacket', () => {
  it('returns null when session blob does not exist', async () => {
    expect(await buildResumePacket('no_such_session_xyz')).toBeNull()
  })

  it('returns a non-empty string when the session blob exists', async () => {
    const session = { files: [{ path: 'src/foo.ts', readCount: 3, lastReadAt: Date.now(), wasEdited: true, sizeBytes: 100 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'test-sess-1', session)
    const packet = await buildResumePacket('test-sess-1')
    expect(packet).not.toBeNull()
    expect(packet!.length).toBeGreaterThan(0)
    expect(packet).toContain('src/foo.ts')
  })

  it('includes edited files in the packet', async () => {
    const session = { files: [{ path: 'src/edited.ts', readCount: 1, lastReadAt: Date.now(), wasEdited: true, sizeBytes: 50 }, { path: 'src/read.ts', readCount: 5, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 50 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'test-sess-2', session)
    const packet = await buildResumePacket('test-sess-2')
    expect(packet).toContain('Edited files')
    expect(packet).toContain('src/edited.ts')
  })

  it('includes recent bash commands when present', async () => {
    // Store real bash output entries.
    const bashEntry1 = { id: 'id1', command: 'npm test', output: 'test output', exitCode: 0, storedAt: Date.now(), sizeBytes: 11 }
    const bashEntry2 = { id: 'id2', command: 'git status', output: 'status output', exitCode: 0, storedAt: Date.now(), sizeBytes: 13 }
    storeBlob(BASH_OUTPUT_SUBDIR, bashEntry1.id, bashEntry1)
    storeBlob(BASH_OUTPUT_SUBDIR, bashEntry2.id, bashEntry2)
    const session = { files: [], hintsShown: [], webFetches: [], bashOutputs: [['hash1', 'id1'], ['hash2', 'id2']] as Array<[string, string]>, curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'test-sess-3', session)
    const packet = await buildResumePacket('test-sess-3')
    expect(packet).toContain('Recent bash commands')
    expect(packet).toContain('npm test')
    expect(packet).toContain('git status')
  })

  it('resolves bash output ids to command text (regression: printed hash instead of command)', async () => {
    // Store real bash output entries.
    const entry1 = { id: 'abc123def456', command: 'npm test', output: 'test output', exitCode: 0, storedAt: Date.now(), sizeBytes: 11 }
    const entry2 = { id: 'xyz789uvw012', command: 'git status', output: 'status output', exitCode: 0, storedAt: Date.now(), sizeBytes: 13 }
    storeBlob(BASH_OUTPUT_SUBDIR, entry1.id, entry1)
    storeBlob(BASH_OUTPUT_SUBDIR, entry2.id, entry2)
    // Record them in session the way the real code does: [commandHash, outputId] pairs.
    const session = { files: [], hintsShown: [], webFetches: [], bashOutputs: [['hash1', entry1.id], ['hash2', entry2.id]] as Array<[string, string]>, curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'test-sess-bash-real', session)
    const packet = await buildResumePacket('test-sess-bash-real')
    expect(packet).toContain('Recent bash commands')
    // Bug: used to print the hash (entry[0]) instead of the command (entry[1]->getBashOutput->command).
    expect(packet).toContain('npm test')
    expect(packet).toContain('git status')
    // Ensure hashes are NOT printed.
    expect(packet).not.toContain('hash1')
    expect(packet).not.toContain('hash2')
  })

  it('packet stays within MAX_RESUME_CHARS cap even for large sessions', async () => {
    const files = Array.from({ length: 500 }, (_, i) => ({ path: `src/module_with_a_long_path_${i}_to_generate_large_text/component.ts`, readCount: i, lastReadAt: Date.now(), wasEdited: i % 3 === 0, sizeBytes: 100 }))
    storeBlob(SESSIONS_SUBDIR, 'test-sess-cap', { files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
    const packet = await buildResumePacket('test-sess-cap')
    expect(packet).not.toBeNull()
    expect(packet!.length).toBeLessThanOrEqual(MAX_RESUME_CHARS + 50)
  })
})

describe('cmdResume', () => {
  it('throws when session not found', async () => {
    await expect(cmdResume({ sessionId: 'no_such_id' })).rejects.toThrow(/no session blob found/i)
  })

  // HAND-DERIVED: a session file that exists but holds bytes JSON cannot parse is not a missing session, and the message must not say it is.
  it('says the session file cannot be parsed, not that it is missing, when it exists but is corrupt', async () => {
    expect(storeBlob(SESSIONS_SUBDIR, 'test-resume-corrupt', { files: [] })).toBe(true)
    const file = blobPath(SESSIONS_SUBDIR, 'test-resume-corrupt')!
    fs.writeFileSync(file, '{"files": [', 'utf8')
    const err = await cmdResume({ sessionId: 'test-resume-corrupt' }).then(() => null, (e: unknown) => e as Error)
    expect(err).not.toBeNull()
    expect(err!.message).not.toMatch(/no session blob found/i)
    expect(err!.message).toMatch(/exists but cannot be parsed/)
    await expect(buildResumePacket('test-resume-corrupt')).resolves.toBeNull()
  })

  it('prints packet text when session exists', async () => {
    const session = { files: [{ path: 'src/x.ts', readCount: 2, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 10 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'test-resume-ok', session)
    await cmdResume({ sessionId: 'test-resume-ok' })
    expect(capturedOutput()).toContain('Resume packet')
  })

  it('emits JSON with sessionId and packet when --json is set', async () => {
    const session = { files: [{ path: 'src/y.ts', readCount: 1, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 5 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'test-resume-json', session)
    await cmdResume({ sessionId: 'test-resume-json', json: true })
    const parsed = JSON.parse(capturedOutput()) as { sessionId: string; packet: string }
    expect(parsed.sessionId).toBe('test-resume-json')
    expect(typeof parsed.packet).toBe('string')
  })
})

// ── D2: compact-hint ──────────────────────────────────────────────────────────

describe('cmdCompactHint', () => {
  it('exits cleanly with no sessions and prints hint', () => {
    cmdCompactHint({})
    const out = capturedOutput()
    expect(out).toContain('Compact hint')
    expect(out).toContain('context:')
  })

  it('emits JSON with tier and fillFraction', () => {
    cmdCompactHint({ json: true })
    const parsed = JSON.parse(capturedOutput()) as { tier: string; fillFraction: number; manifestTokens: number; eventCount: number }
    expect(typeof parsed.tier).toBe('string')
    expect(typeof parsed.fillFraction).toBe('number')
    expect(typeof parsed.manifestTokens).toBe('number')
    expect(typeof parsed.eventCount).toBe('number')
  })

  // A session with exactly one recorded event used to render "1 events". The zero-event and multi-event cases both pass regardless of the singular branch, so pin count==1 explicitly.
  it('text mode: a single recorded event renders "1 event", not "1 events"', () => {
    const session = { files: [], hintsShown: [], webFetches: [['https://example.com/only', 'w0']], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'compact-hint-one-event', session)

    cmdCompactHint({ sessionId: 'compact-hint-one-event' })
    const out = capturedOutput()
    expect(out).toContain('1 event\n')
    expect(out).not.toContain('1 events')
  })

  it('includes autocompact budget line when --trigger auto is set', () => {
    cmdCompactHint({ trigger: 'auto' })
    expect(capturedOutput()).toContain('Auto-compact')
  })

  // Regression: cmdCompactHint used to call getContextPressure() with no argument, which always short-circuits to a hardcoded { fillFraction: 0, tier: 'cool' } regardless of real session activity. Seed enough recorded bash/web activity to push the real session past the 'warm' threshold (0.5) and confirm the reported tier reflects it instead of always 'cool'.
  it('reflects the real session tier instead of a hardcoded "cool"', () => {
    const webFetches: Array<[string, string]> = Array.from({ length: 200 }, (_, i) => [`https://example.com/${i}`, `w${i}`])
    const bashOutputs: Array<[string, string]> = Array.from({ length: 300 }, (_, i) => [`hash${i}`, `out${i}`])
    const session = { files: [], hintsShown: [], webFetches, bashOutputs, curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'compact-hint-real-activity', session)

    cmdCompactHint({ sessionId: 'compact-hint-real-activity', json: true })
    const parsed = JSON.parse(capturedOutput()) as { tier: string; fillFraction: number; eventCount: number }
    expect(parsed.tier).not.toBe('cool')
    expect(parsed.fillFraction).toBeGreaterThan(0.5)
    expect(parsed.eventCount).toBe(500)
  })

  // HAND-DERIVED: the default window is 660000 tokens and an explicit multiplier of 3 makes the limit 1980000; the room left is the limit minus the tokens the fill fraction measures, so it must be computed against that same limit.
  it('--trigger auto prints the limit the fill is measured against and the room left under it', () => {
    const webFetches: Array<[string, string]> = Array.from({ length: 200 }, (_, i) => [`https://example.com/${i}`, `w${i}`])
    const bashOutputs: Array<[string, string]> = Array.from({ length: 300 }, (_, i) => [`hash${i}`, `out${i}`])
    storeBlob(SESSIONS_SUBDIR, 'compact-hint-auto-room', { files: [], hintsShown: [], webFetches, bashOutputs, curlDownloads: [] })
    const cfg = structuredClone(loadConfig())
    const originalMultiplier = cfg.compact_assist.auto_trigger_multiplier
    cfg.compact_assist.auto_trigger_multiplier = 3
    saveConfig(cfg)
    invalidateConfigCache()
    try {
      cmdCompactHint({ sessionId: 'compact-hint-auto-room', json: true })
      const fill = (JSON.parse(capturedOutput()) as { fillFraction: number }).fillFraction
      cmdCompactHint({ sessionId: 'compact-hint-auto-room', trigger: 'auto' })
      const m = /Auto-compact at ([\d,]+) tokens; ~([\d,]+) remaining/.exec(capturedOutput())
      expect(m).not.toBeNull()
      const limit = Number(m![1]!.replaceAll(',', ''))
      const remaining = Number(m![2]!.replaceAll(',', ''))
      expect(limit).toBe(1_980_000)
      expect(Math.abs(remaining - Math.max(0, limit - fill * limit))).toBeLessThanOrEqual(1)
    } finally {
      const restoreCfg = structuredClone(loadConfig())
      restoreCfg.compact_assist.auto_trigger_multiplier = originalMultiplier
      saveConfig(restoreCfg)
      invalidateConfigCache()
    }
  })
})

// ── D2: session-summary ───────────────────────────────────────────────────────

describe('cmdSessionSummary', () => {
  it('reports no sessions found when sessions subdir is empty', () => {
    cmdSessionSummary({})
    expect(capturedOutput()).toContain('No session blobs found')
  })

  it('emits JSON with sessionCount 0 when empty', () => {
    cmdSessionSummary({ json: true })
    const parsed = JSON.parse(capturedOutput()) as { sessionCount: number }
    expect(parsed.sessionCount).toBe(0)
  })

  it('shows session details when a blob exists', () => {
    const session = { files: [{ path: 'src/a.ts', readCount: 2, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 10 }, { path: 'src/b.ts', readCount: 1, lastReadAt: Date.now(), wasEdited: true, sizeBytes: 5 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'summ-test-1', session)
    cmdSessionSummary({})
    const out = capturedOutput()
    expect(out).toContain('Session:')
    expect(out).toContain('summ-test-1')
    expect(out).toContain('Files read:')
  })

  it('emits JSON with sessionId, filesRead, filesEdited when a blob exists', () => {
    const session = { files: [{ path: 'src/c.ts', readCount: 3, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 20 }, { path: 'src/d.ts', readCount: 1, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 8 }, { path: 'src/e.ts', readCount: 2, lastReadAt: Date.now(), wasEdited: true, sizeBytes: 5 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'summ-test-2', session)
    cmdSessionSummary({ json: true })
    const parsed = JSON.parse(capturedOutput()) as { sessionId: string; sessionCount: number; filesRead: number; filesEdited: number; topFiles: string[] }
    expect(parsed.sessionId).toBe('summ-test-2')
    // Pin the real counts and content, not just their types -- a regression swapping the filesRead/filesEdited filters (both are `f.wasEdited === true`/`!== true` predicates over the same array, an easy copy-paste-and-flip mistake) would still satisfy "is a number". Asymmetric fixture (2 unedited, 1 edited) so the two counts differ and a swap is observable -- a 1-and-1 split would make either filter's result indistinguishable.
    expect(parsed.filesRead).toBe(2)
    expect(parsed.filesEdited).toBe(1)
    // Sorted by readCount descending: src/c.ts (3), src/e.ts (2), src/d.ts (1).
    expect(parsed.topFiles).toEqual(['src/c.ts', 'src/e.ts', 'src/d.ts'])
  })
})

// ── D2: cost ──────────────────────────────────────────────────────────────────

describe('cmdCost', () => {
  it('exits cleanly (delegates to runStats)', () => {
    cmdCost({})
    // The isolated data directory has no global.db, so the report names the missing database instead of claiming an empty ledger.
    expect(capturedOutput()).toContain('No stats database at')
  })

  it('with --session reports no session data when empty', () => {
    cmdCost({ session: true })
    expect(capturedOutput()).toMatch(/no session data found|Session:/i)
  })

  it('with --session and blob, shows session stats', () => {
    const session = { files: [{ path: 'src/e.ts', readCount: 4, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 200 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'cost-test-1', session)
    cmdCost({ session: true })
    expect(capturedOutput()).toContain('Session:')
  })

  it('emits JSON with session true when --session --json', () => {
    const session = { files: [{ path: 'src/f.ts', readCount: 1, lastReadAt: Date.now(), wasEdited: false, sizeBytes: 50 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
    storeBlob(SESSIONS_SUBDIR, 'cost-test-2', session)
    cmdCost({ session: true, json: true })
    const parsed = JSON.parse(capturedOutput()) as { session: boolean; totalFiles: number }
    expect(parsed.session).toBe(true)
    expect(parsed.totalFiles).toBe(1)
  })
})

// ── D2: baseline ──────────────────────────────────────────────────────────────

describe('cmdBaseline', () => {
  it('exits cleanly and emits project map text', () => {
    cmdBaseline({})
    const out = capturedOutput()
    expect(out).toMatch(/Project map|Files:/i)
  })

  it('emits JSON with rootDir and fileCount when --json', () => {
    cmdBaseline({ json: true })
    const parsed = JSON.parse(capturedOutput()) as { rootDir: string; fileCount: number; languages: Record<string, number> }
    expect(typeof parsed.rootDir).toBe('string')
    expect(typeof parsed.fileCount).toBe('number')
    expect(typeof parsed.languages).toBe('object')
  })

  it('compact variant is terser than full output', () => {
    // HAND-DERIVED fixture: three source files in a private folder, under repomap.compact_file_threshold so the plain call renders the full form. Run against the repository's own tree (the old cwd), the plain call crossed that threshold and auto-switched to compact too, so the test compared compact with compact, and the Languages line tracked whatever other test files had in the tree at that moment (a one-off 239 vs 231 failure).
    const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-baseline-project-')))
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(project)
    try {
      for (const name of ['a.ts', 'b.py', 'c.rs']) fs.writeFileSync(path.join(project, name), 'x\n')
      cmdBaseline({ subagent: true })
      const compact = capturedOutput()
      stdoutLines.length = 0
      cmdBaseline({})
      const full = capturedOutput()
      expect(compact).not.toContain('## Recent files')
      expect(full).toContain('## Recent files')
      expect(compact.length).toBeLessThan(full.length)
    } finally {
      cwdSpy.mockRestore()
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})

// ── D2 mutation-verify: buildResumePacket cap enforcement ─────────────────────

describe('buildResumePacket cap mutation-verify anchor', () => {
  it('cap-enforcement test: session with very long file paths produces packet at or below MAX_RESUME_CHARS + cap-suffix length', async () => {
    // Each path is 600 chars; with 10 edited + 8 read that is ~11000 chars of file lines alone, well above MAX_RESUME_CHARS=8000.
    const longPath = 'a'.repeat(600)
    const files = Array.from({ length: 500 }, (_, i) => ({ path: `${longPath}_${i}.ts`, readCount: 500 - i, lastReadAt: Date.now(), wasEdited: i < 100, sizeBytes: 100 }))
    storeBlob(SESSIONS_SUBDIR, 'cap-mv-test', { files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
    const packet = await buildResumePacket('cap-mv-test')
    expect(packet).not.toBeNull()
    expect(packet!.length).toBeLessThanOrEqual(MAX_RESUME_CHARS + 60)
  })
})
