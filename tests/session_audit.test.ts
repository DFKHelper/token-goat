/** Coverage for `token-goat session-audit` (src/session_audit.ts): corpus-wide token attribution over Claude Code JSONL transcripts. The fixture below is hand-written JSONL literals and every expected number is derived by hand from those literals, independently of the implementation: usage totals are the arithmetic sums of the usage objects written into the fixture, byte counts are counted off the literal strings, and est-token values are chars/3+1 computed on paper (12 bytes -> 5, 16 -> 6, 35 -> 12, 3 -> 2, 5 -> 2). The load-bearing case is usage deduplication: Claude Code writes one JSONL line per streamed content block, and every line of one API response repeats the same message.id and usage (confirmed empirically: 24,610 assistant lines, 13,263 unique ids in one real transcript). The fixture carries two lines sharing msg_A: summed per line the input total would be 1,200; counted per response it is 600. The distinct-id control (msg_A + msg_B => apiCalls 2) guards the over-fix direction: dedup keyed on anything coarser than message.id would collapse them. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { EstimatedAttribution, MeasuredUsage } from '../src/session_audit.js'
import { auditSessionCorpus, computeCalibration, listCorpusTranscripts } from '../src/session_audit.js'
import { formatSessionAudit } from '../src/session_audit_report.js'
import { runBatched, stopBatchCli } from './helpers/batch-cli.js'

// Passthrough readdirSync so one row can script the next listing; every other call reads the real disk.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) }
})

const L1 = '{"type":"assistant","message":{"id":"msg_A","role":"assistant","usage":{"input_tokens":100,"cache_creation_input_tokens":200,"cache_read_input_tokens":300,"output_tokens":40},"content":[{"type":"text","text":"Hello world!"}]}}'
const L2 = '{"type":"assistant","message":{"id":"msg_A","role":"assistant","usage":{"input_tokens":100,"cache_creation_input_tokens":200,"cache_read_input_tokens":300,"output_tokens":40},"content":[{"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"ls"}}]}}'
const L3 = '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":"line1\\n--- 7 lines omitted ---\\nline9"}]}}'
const L4 = '{"type":"assistant","isSidechain":true,"message":{"id":"msg_B","role":"assistant","usage":{"input_tokens":10,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":5},"content":[{"type":"thinking","thinking":"abc"}]}}'
const L5 = '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"do the thing"}]}}'
const L6 = '{"type":"user","isMeta":true,"message":{"role":"user","content":"meta!"}}'
const L7 = '{"type":"attachment","attachment":{"type":"x"}}'
const L8 = '{"type":"file-history-snapshot","messageId":"m","snapshot":{}}'
const L9 = 'this line is not json'
const L10 = '{"type":"system","subtype":"hook"}'
const ALL_LINES = [L1, L2, L3, L4, L5, L6, L7, L8, L9, L10]

// A subagent transcript nested at depth 4 (<project>/<session>/subagents/*.jsonl), the layout modern Claude Code uses for sidechains. On one real corpus these deep files carried 65% of all API calls, so a walk that stops at depth 2 renders a 43%-of-billing pass as a corpus-wide result.
const D1 = '{"type":"assistant","isSidechain":true,"message":{"id":"msg_S","role":"assistant","usage":{"input_tokens":7,"cache_creation_input_tokens":0,"cache_read_input_tokens":3,"output_tokens":2},"content":[]}}'

let corpusDir = ''

beforeAll(() => {
  corpusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-audit-'))
  const projectDir = path.join(corpusDir, 'C--Projects-example')
  fs.mkdirSync(projectDir)
  fs.writeFileSync(path.join(projectDir, 'session-1.jsonl'), ALL_LINES.join('\n') + '\n')
  const subagentsDir = path.join(projectDir, 'aaaa-session-uuid', 'subagents')
  fs.mkdirSync(subagentsDir, { recursive: true })
  fs.writeFileSync(path.join(subagentsDir, 'agent-1.jsonl'), D1 + '\n')
  fs.mkdirSync(path.join(corpusDir, 'bad.jsonl'))
})

afterAll(() => {
  stopBatchCli()
  fs.rmSync(corpusDir, { recursive: true, force: true })
})

describe('listCorpusTranscripts', () => {
  it('finds transcripts at every depth, including <session>/subagents ones, and treats a directory named *.jsonl as a candidate', () => {
    const files = listCorpusTranscripts(corpusDir)
    expect(files).toEqual([path.join(corpusDir, 'C--Projects-example', 'session-1.jsonl'), path.join(corpusDir, 'C--Projects-example', 'aaaa-session-uuid', 'subagents', 'agent-1.jsonl'), path.join(corpusDir, 'bad.jsonl')].sort())
  })
})

function withScratchDir(prefix: string, body: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  try {
    body(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Whether this process may create symlinks: Windows needs developer mode or the symlink privilege, and the rows that need one skip without it. */
function symlinksAllowed(): boolean {
  let allowed = true
  withScratchDir('tg-session-audit-probe-', (dir) => {
    try {
      fs.symlinkSync(path.join(dir, 'target.txt'), path.join(dir, 'link.txt'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
      allowed = false
    }
  })
  return allowed
}

const SYMLINKS_ALLOWED = symlinksAllowed()

describe('listCorpusTranscripts entry types', () => {
  afterEach(() => {
    vi.mocked(fs.readdirSync).mockRestore()
  })

  // HAND-DERIVED: a FIFO Dirent built from Node's Dirent contract (isFIFO true; file, directory and link predicates false).
  it('leaves a FIFO named *.jsonl out of the listing (stubbed Dirent, nothing opened)', () => {
    withScratchDir('tg-session-audit-stub-', (dir) => {
      const fifo = { name: 'pipe.jsonl', isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false, isFIFO: () => true }
      vi.mocked(fs.readdirSync).mockImplementationOnce((() => [fifo]) as unknown as typeof fs.readdirSync)
      expect(listCorpusTranscripts(dir)).toEqual([])
    })
  })

  it.skipIf(process.platform === 'win32')('leaves a real FIFO named *.jsonl out of the listing, never opened', () => {
    withScratchDir('tg-session-audit-fifo-', (dir) => {
      // HAND-DERIVED: mkfifo creates a named pipe; the test lists the directory and never opens the pipe.
      execFileSync('mkfifo', [path.join(dir, 'pipe.jsonl')])
      expect(listCorpusTranscripts(dir)).toEqual([])
    })
  })

  it.skipIf(!SYMLINKS_ALLOWED)('keeps a symlink to a regular transcript in the listing', () => {
    withScratchDir('tg-session-audit-link-', (dir) => {
      fs.writeFileSync(path.join(dir, 'target.txt'), 'target\n')
      fs.symlinkSync(path.join(dir, 'target.txt'), path.join(dir, 'linked.jsonl'))
      expect(listCorpusTranscripts(dir)).toEqual([path.join(dir, 'linked.jsonl')])
    })
  })

  // HAND-DERIVED: a link whose target was never created; statSync on it throws ENOENT.
  it.skipIf(!SYMLINKS_ALLOWED)('leaves a broken link named *.jsonl out of the listing without throwing', () => {
    withScratchDir('tg-session-audit-broken-', (dir) => {
      fs.symlinkSync(path.join(dir, 'missing.txt'), path.join(dir, 'broken.jsonl'))
      expect(listCorpusTranscripts(dir)).toEqual([])
    })
  })
})

describe('auditSessionCorpus', () => {
  it('reports the full audit with usage deduplicated per API response, never per JSONL line', async () => {
    const s = await auditSessionCorpus({ dir: corpusDir })
    expect(s.filesScanned).toBe(2)
    expect(s.filesFailed).toBe(1)
    expect(s.lines).toBe(11)
    expect(s.parseFailedLines).toBe(1)
    expect(s.totalBytes).toBe(ALL_LINES.concat([D1]).reduce((acc, l) => acc + Buffer.byteLength(l, 'utf8'), 0))
    expect(s.measured).toEqual({ apiCalls: 3, inputTokens: 117, cacheCreationTokens: 200, cacheReadTokens: 303, outputTokens: 47 })
    expect(s.measuredSidechain).toEqual({ apiCalls: 2, inputTokens: 17, cacheCreationTokens: 0, cacheReadTokens: 3, outputTokens: 7 })
    expect(s.tools).toEqual([{ name: 'Bash', calls: 1, resultBytes: 35, resultEstTokens: 12 }])
    expect(s.omissionMarkers).toEqual({ fires: 1, linesOmitted: 7 })
    expect(s.estimated.assistantText).toEqual({ count: 1, bytes: 12, estTokens: 5 })
    expect(s.estimated.assistantThinking).toEqual({ count: 1, bytes: 3, estTokens: 2 })
    expect(s.estimated.toolUseInputs).toEqual({ count: 1, bytes: 16, estTokens: 6 })
    expect(s.estimated.toolResults).toEqual({ count: 1, bytes: 35, estTokens: 12 })
    expect(s.estimated.userTurns).toEqual({ count: 1, bytes: 12, estTokens: 5 })
    expect(s.estimated.harnessMeta).toEqual({ count: 1, bytes: 5, estTokens: 2 })
    expect(s.estimated.attachments.count).toBe(1)
    expect(s.estimated.attachments.bytes).toBe(Buffer.byteLength(L7, 'utf8'))
    expect(s.estimated.system.count).toBe(1)
    expect(s.estimated.system.bytes).toBe(Buffer.byteLength(L10, 'utf8'))
    expect(s.estimated.otherLocal.count).toBe(2)
    expect(s.estimated.otherLocal.bytes).toBe(Buffer.byteLength(L8, 'utf8') + Buffer.byteLength(L9, 'utf8'))
    expect(Object.keys(s.lineTypes).sort()).toEqual(['assistant', 'attachment', 'file-history-snapshot', 'system', 'user'])
    expect(s.lineTypes['assistant']!.lines).toBe(4)
    expect(s.lineTypes['user']!.lines).toBe(3)
    // agent-1.jsonl is the only lane file: one usage (7+0+3 = 10 prefix tokens, 1 call), no user turn (brief 0). Billed-equiv on paper: round(10 x 1.25) = 13. The main-file Bash tool_result must NOT enter the Read-interception census.
    expect(s.sidechainLanes).toEqual({ laneFiles: 1, lanesWithUsage: 1, meanFirstCallPrefixTokens: 10, medianFirstCallPrefixTokens: 10, p90FirstCallPrefixTokens: 10, meanCallsPerLane: 1, meanBriefBytes: 0, prefixBilledEquivTokens: 13 })
    // agent-1.jsonl has no sibling agent-1.meta.json, so its lane groups under '(none)'.
    expect(s.laneAgentTypes).toEqual([{ agentType: '(none)', lanes: 1, lanesWithUsage: 1, meanFirstCallPrefixTokens: 10, medianFirstCallPrefixTokens: 10 }])
    expect(s.readInterception).toEqual({ readResults: 0, divertedByMarker: 0, divertedBytes: 0, fullServesOver10k: 0, fullServeBytesOver10k: 0, fullServesFirstRead: 0, fullServesRepeat: 0, repeatBytes: 0, repeatWithRange: 0, repeatFullNoRange: 0, repeatInHookedSessions: 0, repeatFullNoRangeInHookedSessions: 0, repeatFullNoRangeHookedAfterCompaction: 0, fullServesPathUnknown: 0 })
    // L3's Bash result is 35 bytes with no [token-goat marker: one small-unmarked entry, nothing untouched.
    expect(s.bashInterception).toEqual({ bashResults: 1, markedByFilter: 0, markedBytes: 0, smallUntouched: 1, smallUntouchedBytes: 35, untouched: 0, untouchedBytes: 0, untouchedEstTokens: 0, untouchedRereadTokens: 0, untouchedBilledEquivTokens: 0, untouchedHeads: [] })
    const zero = { apiCalls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 }
    expect(s.positionDeciles).toEqual([
      { decile: 1, apiCalls: 2, inputTokens: 610, cacheReadTokens: 303, outputTokens: 42 },
      { decile: 2, ...zero },
      { decile: 3, ...zero },
      { decile: 4, ...zero },
      { decile: 5, ...zero },
      { decile: 6, apiCalls: 1, inputTokens: 10, cacheReadTokens: 0, outputTokens: 5 },
      { decile: 7, ...zero },
      { decile: 8, ...zero },
      { decile: 9, ...zero },
      { decile: 10, ...zero },
    ])
  })

  it('rejects a missing corpus root rather than reporting an empty result as complete', async () => {
    await expect(auditSessionCorpus({ dir: path.join(corpusDir, 'does-not-exist') })).rejects.toThrow(/session corpus directory not found/)
  })

  it('rejects a corpus root containing no transcripts rather than rendering a zero report', async () => {
    const empty = path.join(corpusDir, 'empty-root')
    fs.mkdirSync(empty, { recursive: true })
    await expect(auditSessionCorpus({ dir: empty })).rejects.toThrow(/no \.jsonl session transcripts found/)
  })
})

describe('formatSessionAudit', () => {
  it('renders aggregate counts only, with measured and estimated ledgers in separate sections', async () => {
    const s = await auditSessionCorpus({ dir: corpusDir })
    const text = formatSessionAudit(s)
    expect(text).toContain('Files: 2 scanned, 1 unreadable')
    expect(text).toContain('API calls: 3 (sidechain: 2)')
    expect(text).toContain('Output tokens:      47')
    expect(text).toContain('Input, uncached:    117')
    expect(text).toContain('Input, cache-write: 200')
    expect(text).toContain('Input, cache-read:  303')
    expect(text).toContain('fires: 1, lines discarded: 7')
    expect(text).toContain('NOT billed units')
    expect(text).not.toContain('Hello world!')
    expect(text).not.toContain('do the thing')
    expect(text).not.toContain('C--Projects-example')
  })

  // HAND-DERIVED: 117 + 200 = 317 is the sum of the fixture's own usage objects, the same two numbers the section above already asserts separately. The point of the assertion is that the calibration reads the pair and not `input_tokens` alone -- 117 would appear here if it did.
  it('measures the estimate against input + cache-write, never against uncached input alone', async () => {
    const s = await auditSessionCorpus({ dir: corpusDir })
    expect(s.calibration.measuredFirstWriteTokens).toBe(317)
    const text = formatSessionAudit(s)
    expect(text).toContain('## Estimator calibration')
    expect(text).toContain('Measured first-write tokens:                 317')
    expect(text).toMatch(/Estimator error: +[+-]\d+\.\d% (over|under) measured/)
  })
})

describe('computeCalibration', () => {
  /** HAND-DERIVED: a category table written for the arithmetic, not read back out of an audit run. */
  function attribution(bytes: number, estTokens: number): EstimatedAttribution {
    const zero = { count: 0, bytes: 0, estTokens: 0 }
    return {
      // One visible category carries everything; the rest are zero so the expected sums are the literals above.
      toolResults: { count: 1, bytes, estTokens },
      assistantText: { ...zero },
      assistantThinking: { ...zero },
      toolUseInputs: { ...zero },
      attachments: { ...zero },
      userTurns: { ...zero },
      harnessMeta: { ...zero },
      system: { ...zero },
      // Local bookkeeping is deliberately large: it must not reach either side of the comparison.
      otherLocal: { count: 9, bytes: 999_999, estTokens: 333_333 },
    }
  }

  const usage = (inputTokens: number, cacheCreationTokens: number): MeasuredUsage => ({ apiCalls: 1, inputTokens, cacheCreationTokens, cacheReadTokens: 500_000, outputTokens: 7 })

  it('excludes local bookkeeping and cache reads, which are the two ways this comparison goes wrong', () => {
    const cal = computeCalibration(attribution(3000, 1000), usage(400, 600))
    expect(cal.modelVisibleBytes).toBe(3000)
    expect(cal.estimatedTokens).toBe(1000)
    expect(cal.measuredFirstWriteTokens).toBe(1000)
    expect(cal.relativeError).toBe(0)
    expect(cal.bytesPerMeasuredToken).toBe(3)
  })

  it('reports the sign of the error, since an estimate under the billed figure is the expected direction', () => {
    // 800 estimated against 1000 measured is -20%; 4000 bytes over 1000 tokens is 4.0 bytes/token.
    const cal = computeCalibration(attribution(4000, 800), usage(1000, 0))
    expect(cal.relativeError).toBeCloseTo(-0.2, 10)
    expect(cal.bytesPerMeasuredToken).toBe(4)
  })

  it('returns zero rather than a division by zero when nothing was billed', () => {
    const cal = computeCalibration(attribution(4000, 800), usage(0, 0))
    expect(cal.relativeError).toBe(0)
    expect(cal.bytesPerMeasuredToken).toBe(0)
  })
})

describe('session-audit via the built bundle', () => {
  it('reports the same measured ledger through real CLI dispatch with --json', async () => {
    const res = await runBatched(['session-audit', '--dir', corpusDir, '--json'])
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout) as { measured: unknown; filesScanned: number; filesFailed: number; tools: unknown }
    expect(parsed.measured).toEqual({ apiCalls: 3, inputTokens: 117, cacheCreationTokens: 200, cacheReadTokens: 303, outputTokens: 47 })
    expect(parsed.filesScanned).toBe(2)
    expect(parsed.filesFailed).toBe(1)
    expect(parsed.tools).toEqual([{ name: 'Bash', calls: 1, resultBytes: 35, resultEstTokens: 12 }])
  })

  it('fails with a clear error on a missing corpus root', async () => {
    const res = await runBatched(['session-audit', '--dir', path.join(corpusDir, 'nope')])
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain('session corpus directory not found')
  })
})

/** Attachment-kind census fixture, derived by hand from the literals below, independently of the implementation. Call sequence (main lane): A1 at call 0, C1, A2 at call 1, C2, compact boundary (flushes A1: 5 tok x 2 calls = 10, A2: 4 tok x 1 = 4), A3 at call 2 (identical to A1), H2 at call 2, C3, end of file (flushes A3: 5 x 1 = 5, H2: 1 x 1 = 1). Sidechain lane: SA at side call 0, S1, end of file (flushes SA: 2 tok x 1 side call = 2). The sidechain attachment is the lane control: merged into the main call sequence it would sit at main call 0 and flush at the main boundary as 2 tok x 2 calls = 4, not 2. Visible bytes deep-sum every string in the visible fields, so A2's block discriminator value "text" counts (6 content + 4 = 10). Est-tokens are bytes/3+1 on paper: 12 -> 5, 10 -> 4, 3 -> 2, 2 -> 1. Billed equivalents on paper: round(1.25 x est + 0.1 x reread) = 14, 5, 3, 1. */
/** Sidechain-lane and Read-interception fixture, expected values derived by hand from the literals. Lane 1: first usage 100+900+0 = 1000 prefix tokens, 2 distinct calls, brief "please do X" = 11 bytes; billed-equiv on paper: round(1000 x (1.25 + 0.1 x 1)) = 1350. Lane 2 carries no usage at all: it must count in laneFiles but stay OUT of every mean (counting it as prefix 0 would drag meanFirstCallPrefixTokens to 500). Reads, main file: R1 is a 52-byte divert message (counted); R2 is a 12,000-byte full serve (counted, and its trailing marker-like text must not divert it because it is over the size cap); R3 is a 5-byte ordinary result (neither); R4 is a 3,000-byte body mentioning a token-goat command (neither: over the divert cap, under the full-serve floor). */
describe('sidechain lane and read interception census', () => {
  // DIVERT_TEXT wording FORMAT-DERIVED.
  const DIVERT_TEXT = 'a.md was already read this session. Use the cache.'
  const R_USE = (id: string): string => `{"type":"assistant","message":{"id":"msg_ru_${id}","role":"assistant","content":[{"type":"tool_use","id":"${id}","name":"Read","input":{"file_path":"a.md"}}]}}`
  // CAPTURE is_error shape: dbbf6b4b-2366-4086-84af-e082e79212ee.jsonl call_c70d852691fb4925aab97c1c.
  const R1 = `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"r1","is_error":true,"content":"${DIVERT_TEXT}"}]}}`
  const BIG = 'A'.repeat(11950) + ' Use `token-goat section "a.md::H"' + 'B'.repeat(16)
  const R2 = `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"r2","content":"${BIG.replace(/"/g, '\\"')}"}]}}`
  const R3 = '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"r3","content":"hello"}]}}'
  const MID = 'C'.repeat(2960) + ' Use `token-goat read "a.ts::fn"'
  const R4 = `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"r4","content":"${MID.replace(/"/g, '\\"')}"}]}}`
  const LANE1 = [
    '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"please do X"}]}}',
    '{"type":"assistant","isSidechain":true,"message":{"id":"msg_L1a","role":"assistant","usage":{"input_tokens":100,"cache_creation_input_tokens":900,"cache_read_input_tokens":0,"output_tokens":1},"content":[]}}',
    '{"type":"assistant","isSidechain":true,"message":{"id":"msg_L1b","role":"assistant","usage":{"input_tokens":5,"cache_creation_input_tokens":20,"cache_read_input_tokens":1000,"output_tokens":1},"content":[]}}',
  ]
  const LANE2 = ['{"type":"attachment","attachment":{"type":"task_status"}}']
  let laneDir = ''

  beforeAll(() => {
    laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-lanes-'))
    const projectDir = path.join(laneDir, 'C--Projects-lanes')
    const subagentsDir = path.join(projectDir, 'sess-uuid', 'subagents')
    fs.mkdirSync(subagentsDir, { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'main.jsonl'), [R_USE('r1'), R1, R_USE('r2'), R2, R_USE('r3'), R3, R_USE('r4'), R4].join('\n') + '\n')
    fs.writeFileSync(path.join(subagentsDir, 'agent-lane1.jsonl'), LANE1.join('\n') + '\n')
    fs.writeFileSync(path.join(subagentsDir, 'agent-lane2.jsonl'), LANE2.join('\n') + '\n')
  })

  afterAll(() => {
    fs.rmSync(laneDir, { recursive: true, force: true })
  })

  it('rolls up lane spawn prefixes over lanes with usage only, and classifies Read results into divert, full-serve, and neither', async () => {
    const s = await auditSessionCorpus({ dir: laneDir })
    expect(s.sidechainLanes).toEqual({ laneFiles: 2, lanesWithUsage: 1, meanFirstCallPrefixTokens: 1000, medianFirstCallPrefixTokens: 1000, p90FirstCallPrefixTokens: 1000, meanCallsPerLane: 2, meanBriefBytes: 11, prefixBilledEquivTokens: 1350 })
    // Both lanes lack a meta.json; only lane 1 carries usage.
    expect(s.laneAgentTypes).toEqual([{ agentType: '(none)', lanes: 2, lanesWithUsage: 1, meanFirstCallPrefixTokens: 1000, medianFirstCallPrefixTokens: 1000 }])
    // R2's full serve of a.md is a REPEAT: R1's earlier tool_use already targeted a.md, no offset/limit on R2's call, and no token-goat hook fire appears in the transcript.
    expect(s.readInterception).toEqual({ readResults: 4, divertedByMarker: 1, divertedBytes: Buffer.byteLength(DIVERT_TEXT, 'utf8'), fullServesOver10k: 1, fullServeBytesOver10k: Buffer.byteLength(BIG, 'utf8'), fullServesFirstRead: 0, fullServesRepeat: 1, repeatBytes: Buffer.byteLength(BIG, 'utf8'), repeatWithRange: 0, repeatFullNoRange: 1, repeatInHookedSessions: 0, repeatFullNoRangeInHookedSessions: 0, repeatFullNoRangeHookedAfterCompaction: 0, fullServesPathUnknown: 0 })
  })

  it('renders both new sections and reports the same rollups through real CLI dispatch with --json', async () => {
    const s = await auditSessionCorpus({ dir: laneDir })
    const text = formatSessionAudit(s)
    expect(text).toContain('Lane files: 2 (1 with usage)')
    expect(text).toContain('First-call prefix tokens: mean 1,000, median 1,000, p90 1,000')
    expect(text).toContain('Prefix billed-equiv tokens: 1,350 (write x 1.25, then x 0.1 per later call in the lane)')
    expect(text).toContain('Read results: 4; diverted by marker: 1 (50 bytes); full serves >=10 KiB: 1 (12,000 bytes)')
    expect(text).toContain('first read 0, repeat 1 (12,000 bytes), path unknown 0')
    expect(text).toContain('Repeats: with offset/limit 0 (deliberate paging), whole-file 1 (divert-miss candidates), in sessions with a token-goat hook fire 0')
    const res = await runBatched(['session-audit', '--dir', laneDir, '--json'])
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout) as { sidechainLanes: unknown; readInterception: unknown }
    expect(parsed.sidechainLanes).toEqual(s.sidechainLanes)
    expect(parsed.readInterception).toEqual(s.readInterception)
  })
})

describe('attachment kind census', () => {
  const A1 = '{"type":"attachment","attachment":{"type":"skill_listing","content":"0123456789AB","skillCount":1}}'
  const C1 = '{"type":"assistant","message":{"id":"msg_C","role":"assistant","usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1},"content":[]}}'
  const A2 = '{"type":"attachment","attachment":{"type":"task_reminder","content":[{"type":"text","text":"abcdef"}]}}'
  const SA = '{"type":"attachment","isSidechain":true,"attachment":{"type":"file","content":{"text":"xyz"}}}'
  const H1 = '{"type":"attachment","attachment":{"type":"hook_success","hookEvent":"PreToolUse","hookName":"PreToolUse:Read","command":"node token-goat hook pre-read","content":"","stdout":"0123456789","stderr":"","exitCode":0}}'
  const C2 = '{"type":"assistant","message":{"id":"msg_D","role":"assistant","usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1},"content":[]}}'
  const B = '{"type":"system","subtype":"compact_boundary"}'
  const A3 = A1
  const H2 = '{"type":"attachment","attachment":{"type":"hook_success","hookEvent":"PreToolUse","hookName":"PreToolUse:Bash","command":"powershell foo","content":"xy","stdout":"xy","stderr":"","exitCode":0}}'
  const C3 = '{"type":"assistant","message":{"id":"msg_E","role":"assistant","usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1},"content":[]}}'
  const S1 = '{"type":"assistant","isSidechain":true,"message":{"id":"msg_F","role":"assistant","usage":{"input_tokens":2,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1},"content":[]}}'
  const CENSUS_LINES = [A1, SA, C1, A2, H1, C2, B, A3, H2, C3, S1]
  const EXPECTED_KINDS = [
    { kind: 'skill_listing', injections: 2, lineBytes: 2 * Buffer.byteLength(A1, 'utf8'), visibleBytes: 24, estTokens: 10, rereadTokens: 15, billedEquivTokens: 14, repeatedIdentical: 1, repeatedChanged: 0 },
    { kind: 'task_reminder', injections: 1, lineBytes: Buffer.byteLength(A2, 'utf8'), visibleBytes: 10, estTokens: 4, rereadTokens: 4, billedEquivTokens: 5, repeatedIdentical: 0, repeatedChanged: 0 },
    { kind: 'file', injections: 1, lineBytes: Buffer.byteLength(SA, 'utf8'), visibleBytes: 3, estTokens: 2, rereadTokens: 2, billedEquivTokens: 3, repeatedIdentical: 0, repeatedChanged: 0 },
    { kind: 'hook_success', injections: 2, lineBytes: Buffer.byteLength(H1, 'utf8') + Buffer.byteLength(H2, 'utf8'), visibleBytes: 2, estTokens: 1, rereadTokens: 1, billedEquivTokens: 1, repeatedIdentical: 0, repeatedChanged: 1 },
  ]
  const EXPECTED_HOOKS = [
    { origin: 'other', event: 'PreToolUse', fires: 1, stdoutBytes: 2, contextBytes: 2 },
    { origin: 'token-goat', event: 'PreToolUse', fires: 1, stdoutBytes: 10, contextBytes: 0 },
  ]
  let censusDir = ''

  beforeAll(() => {
    censusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-census-'))
    const projectDir = path.join(censusDir, 'C--Projects-census')
    fs.mkdirSync(projectDir)
    fs.writeFileSync(path.join(projectDir, 'session-2.jsonl'), CENSUS_LINES.join('\n') + '\n')
  })

  afterAll(() => {
    fs.rmSync(censusDir, { recursive: true, force: true })
  })

  it('rolls up per-kind visible bytes, compaction-capped reread cost per lane, and repeat detection', async () => {
    const s = await auditSessionCorpus({ dir: censusDir })
    expect(s.attachmentKinds).toEqual(EXPECTED_KINDS)
    expect(s.hookOutputs).toEqual(EXPECTED_HOOKS)
  })

  it('renders both census sections and reports the same rollups through real CLI dispatch with --json', async () => {
    const s = await auditSessionCorpus({ dir: censusDir })
    const text = formatSessionAudit(s)
    expect(text).toContain('## Attachment kinds by modeled billed cost (model-visible fields only; NOT billed units)')
    expect(text).toContain('## Hook stdout channel (hook_success attachments; context-bytes is the model-visible share)')
    const res = await runBatched(['session-audit', '--dir', censusDir, '--json'])
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout) as { attachmentKinds: unknown; hookOutputs: unknown }
    expect(parsed.attachmentKinds).toEqual(EXPECTED_KINDS)
    expect(parsed.hookOutputs).toEqual(EXPECTED_HOOKS)
  })
})

/** Bash fire-rate and Read first/repeat census fixture, expected values derived by hand from the inputs below, independently of the implementation. Bash: b1 is 2,000 bytes unmarked (untouched; head "rg" after stripping the FOO=1 env assignment, the cd prefix, the quoted Windows path, and .exe); b2 carries a literal [token-goat: marker (marked, 34 bytes); b3 is 4 bytes (small); b4 is 1,500 bytes mentioning token-goat WITHOUT a bracket marker (untouched, head "node"): the over-match control for the marker regex; b5 is 1,100 bytes untouched behind a NEWLINE-separated cd prefix (head "npm", not "cd"). Est-tokens on paper (floor(bytes/3)+1): 2,000 -> 667, 1,500 -> 501, 1,100 -> 367, sum 1,535. Residency: b1 lands at main call 0, two usage calls then a compact boundary flush it at 667 x 2 = 1,334; a third usage call follows the boundary (the flush-timing control: settling b1 at end of file instead would score 667 x 3 = 2,001); b4 and b5 land at call 3 and flush at end of file for 0. Billed equiv: round(1.25 x 1,535 + 0.1 x 1,334) = 2,052. Reads: rr1 is a first full serve (10,300 B); rr2 re-targets the same path under a different spelling and case with offset/limit (repeat, paging, 10,250 B); rr3 repeats it whole after a second compact boundary (a hooked whole-file repeat that is nonetheless correct by design: compaction evicted the content, 10,400 B); rr9's tool_use carries no file_path (path unknown, 10,240 B). A token-goat hook_success line makes both repeats count as hooked. The lane's sibling agent-t1.meta.json carries agentType "coder" (prefix 40+0+10 = 50). */
describe('bash filter fire-rate and read repeat census', () => {
  const use = (id: string, name: string, input: Record<string, unknown>): string => JSON.stringify({ type: 'assistant', message: { id: `msg_use_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
  const result = (id: string, content: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })
  const call = (id: string): string => JSON.stringify({ type: 'assistant', message: { id, role: 'assistant', usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 }, content: [] } })
  const MAIN = [
    use('b1', 'Bash', { command: 'FOO=1 cd /somewhere && "C:\\Tools\\Rg.EXE" pattern' }),
    result('b1', 'X'.repeat(2000)),
    call('msg_bc1'),
    call('msg_bc2'),
    '{"type":"system","subtype":"compact_boundary"}',
    call('msg_bc3'),
    use('b2', 'Bash', { command: 'git status' }),
    result('b2', 'ok [token-goat: collapsed 3 lines]'),
    use('b3', 'Bash', { command: 'ls' }),
    result('b3', 'tiny'),
    use('b4', 'Bash', { command: 'node script.js' }),
    result('b4', 'Y'.repeat(1479) + ' run token-goat stats'),
    use('b5', 'Bash', { command: 'cd /some/dir\nnpm run build' }),
    result('b5', 'Z'.repeat(1100)),
    use('rr1', 'Read', { file_path: 'C:\\Proj\\Big.TXT' }),
    result('rr1', 'A'.repeat(10300)),
    use('rr2', 'Read', { file_path: 'c:/proj/big.txt', offset: 100, limit: 50 }),
    result('rr2', 'B'.repeat(10250)),
    '{"type":"system","subtype":"compact_boundary"}',
    use('rr3', 'Read', { file_path: 'C:\\Proj\\Big.TXT' }),
    result('rr3', 'C'.repeat(10400)),
    use('rr9', 'Read', {}),
    result('rr9', 'D'.repeat(10240)),
    '{"type":"attachment","attachment":{"type":"hook_success","hookEvent":"PreToolUse","hookName":"PreToolUse:Read","command":"node token-goat hook pre-read","content":"","stdout":"","stderr":"","exitCode":0}}',
  ]
  const LANE = ['{"type":"assistant","isSidechain":true,"message":{"id":"msg_lt1","role":"assistant","usage":{"input_tokens":40,"cache_creation_input_tokens":0,"cache_read_input_tokens":10,"output_tokens":1},"content":[]}}']
  const EXPECTED_BASH = { bashResults: 5, markedByFilter: 1, markedBytes: 34, smallUntouched: 1, smallUntouchedBytes: 4, untouched: 3, untouchedBytes: 4600, untouchedEstTokens: 1535, untouchedRereadTokens: 1334, untouchedBilledEquivTokens: 2052, untouchedHeads: [{ head: 'rg', results: 1, bytes: 2000 }, { head: 'node', results: 1, bytes: 1500 }, { head: 'npm', results: 1, bytes: 1100 }] }
  const EXPECTED_READ = { readResults: 4, divertedByMarker: 0, divertedBytes: 0, fullServesOver10k: 4, fullServeBytesOver10k: 41190, fullServesFirstRead: 1, fullServesRepeat: 2, repeatBytes: 20650, repeatWithRange: 1, repeatFullNoRange: 1, repeatInHookedSessions: 2, repeatFullNoRangeInHookedSessions: 1, repeatFullNoRangeHookedAfterCompaction: 1, fullServesPathUnknown: 1 }
  const EXPECTED_LANE_TYPES = [{ agentType: 'coder', lanes: 1, lanesWithUsage: 1, meanFirstCallPrefixTokens: 50, medianFirstCallPrefixTokens: 50 }]
  let censusDir = ''

  beforeAll(() => {
    censusDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-bash-'))
    const projectDir = path.join(censusDir, 'C--Projects-bashcensus')
    const subagentsDir = path.join(projectDir, 'sess-b-uuid', 'subagents')
    fs.mkdirSync(subagentsDir, { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'main.jsonl'), MAIN.join('\n') + '\n')
    fs.writeFileSync(path.join(subagentsDir, 'agent-t1.jsonl'), LANE.join('\n') + '\n')
    fs.writeFileSync(path.join(subagentsDir, 'agent-t1.meta.json'), '{"agentType":"coder","description":"x","parentAgentId":"root","spawnDepth":1,"toolUseId":"tux"}')
  })

  afterAll(() => {
    fs.rmSync(censusDir, { recursive: true, force: true })
  })

  it('classifies Bash results into marked, small, and untouched with residency-based billed equivalents and command-head buckets', async () => {
    const s = await auditSessionCorpus({ dir: censusDir })
    expect(s.bashInterception).toEqual(EXPECTED_BASH)
  })

  it('splits full serves into first read, ranged repeat, whole-file repeat, and unknown path, and attributes repeats to hooked sessions', async () => {
    const s = await auditSessionCorpus({ dir: censusDir })
    expect(s.readInterception).toEqual(EXPECTED_READ)
  })

  it('rolls up lanes by agentType from the sibling meta.json', async () => {
    const s = await auditSessionCorpus({ dir: censusDir })
    expect(s.laneAgentTypes).toEqual(EXPECTED_LANE_TYPES)
  })

  it('renders the new sections without leaking command lines or paths, and reports the same rollups through real CLI dispatch with --json', async () => {
    const s = await auditSessionCorpus({ dir: censusDir })
    const text = formatSessionAudit(s)
    expect(text).toContain('## Bash filter fire-rate (token-goat in-band markers inside Bash tool results)')
    expect(text).toContain('Bash results: 5; marked by a filter: 1 (34 bytes); small unmarked <1,024 B: 1 (4 bytes)')
    expect(text).toContain('Untouched >=1,024 B: 3 (4,600 bytes, est-tokens 1,535, billed-equiv 2,052)')
    expect(text).toContain('A filter that matched but fell under the 100-byte net-savings floor leaves no transcript trace and counts as untouched here.')
    expect(text).toMatch(/^ {2}rg +results +1 {2}bytes +2,000$/m)
    expect(text).toMatch(/^ {2}node +results +1 {2}bytes +1,500$/m)
    expect(text).toMatch(/^ {2}npm +results +1 {2}bytes +1,100$/m)
    expect(text).toContain('first read 1, repeat 2 (20,650 bytes), path unknown 1')
    expect(text).toContain('Repeats: with offset/limit 1 (deliberate paging), whole-file 1 (divert-miss candidates), in sessions with a token-goat hook fire 2 (whole-file among them: 1, of which post-compaction and so correct by design: 1)')
    expect(text).toMatch(/^ {2}type coder +lanes +1 \(1 with usage\) {2}prefix mean +50, median +50$/m)
    expect(text).not.toContain('Rg.EXE')
    expect(text).not.toContain('Big.TXT')
    expect(text).not.toContain('script.js')
    expect(text).not.toContain('big.txt')
    expect(text).not.toContain('C--Projects-bashcensus')
    const res = await runBatched(['session-audit', '--dir', censusDir, '--json'])
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout) as { bashInterception: unknown; readInterception: unknown; laneAgentTypes: unknown }
    expect(parsed.bashInterception).toEqual(EXPECTED_BASH)
    expect(parsed.readInterception).toEqual(EXPECTED_READ)
    expect(parsed.laneAgentTypes).toEqual(EXPECTED_LANE_TYPES)
  })

  it('supports auditing a single .jsonl file directly', async () => {
    const singleFile = path.join(censusDir, 'C--Projects-bashcensus', 'main.jsonl')
    const files = listCorpusTranscripts(singleFile)
    expect(files).toEqual([singleFile])

    const s = await auditSessionCorpus({ dir: singleFile })
    expect(s.filesScanned).toBe(1)
  })

  it('supports the audit-session command alias via CLI dispatch', async () => {
    const res = await runBatched(['audit-session', '--dir', censusDir, '--json'])
    expect(res.status).toBe(0)
    const parsed = JSON.parse(res.stdout) as { bashInterception: unknown; filesScanned: number }
    expect(parsed.filesScanned).toBe(2)
  })

  it('parses VS Code chat session jsonl format safely without errors', async () => {
    // Its own directory: a file added to the shared census corpus changed the file count the audit-session alias row asserts, whenever this row ran first.
    const ownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-vscode-'))
    const tempFile = path.join(ownDir, 'vscode_chat.jsonl')
    const vscodeLines = [
      JSON.stringify({ kind: 1, v: { type: 'user', text: 'hello' } }),
      JSON.stringify({
        kind: 2,
        v: {
          type: 'assistant',
          model: 'copilot-chat',
          references: [],
          toolCalls: [{ name: 'read_file', arguments: { path: 'file.txt' } }],
        },
      }),
      JSON.stringify({ kind: 3, v: { result: 'content' } }),
    ]
    try {
      fs.writeFileSync(tempFile, vscodeLines.join('\n') + '\n')
      const s = await auditSessionCorpus({ dir: tempFile })
      expect(s.filesScanned).toBe(1)
      expect(s.parseFailedLines).toBe(0)
    } finally {
      fs.rmSync(ownDir, { recursive: true, force: true })
    }
  })
})

// Fixture: tests/fixtures/transcript_redacted_thinking.jsonl (FORMAT-DERIVED from the redacted_thinking shape in the Anthropic thinking docs). The opaque `data` payload is synthetic; its length is the expected byte count.
describe('redacted_thinking blocks in the corpus audit', () => {
  const OPAQUE_DATA = 'SYNTHETIC-OPAQUE-PAYLOAD-0000000000000000'

  it('counts the redacted_thinking data payload as assistant thinking, not as text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-redacted-thinking-'))
    try {
      fs.copyFileSync(path.join(__dirname, 'fixtures', 'transcript_redacted_thinking.jsonl'), path.join(dir, 'session-redacted.jsonl'))
      const s = await auditSessionCorpus({ dir })
      expect(s.estimated.assistantThinking.count).toBe(1)
      expect(s.estimated.assistantThinking.bytes).toBe(OPAQUE_DATA.length)
      expect(s.estimated.assistantText).toMatchObject({ count: 1, bytes: 'Done.'.length })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Already-read claims: a deny is true only if a Read result for its path came earlier in the same epoch. Provenance: tool_use and tool_result shapes match this file's existing rows (format, not a capture). Provenance: deny wording FORMAT-DERIVED from src/hooks_read.ts:1246 (emitter text, not a capture). Provenance: compact_boundary CAPTURE per tests/resident_context.test.ts header (read off real transcripts). Provenance: sequences HAND-DERIVED from the epoch rule; non-Claude-Code record HAND-DERIVED (response_item).
const READ_USE = (id: string, file: string, top: Record<string, unknown> = {}): string => JSON.stringify({ ...top, type: 'assistant', message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] } })
const READ_SERVED = (id: string, text: string, top: Record<string, unknown> = {}): string => JSON.stringify({ ...top, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })
// Deny marker is_error: true (CAPTURE: session_audit_tool_errors.test.ts:27, :45 Glob/Skill; :17, :33 Read).
const READ_DENIED = (id: string, text: string, top: Record<string, unknown> = {}): string => JSON.stringify({ ...top, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }] } })
// The Read deny form (ALREADY_READ_DENY) is FORMAT-DERIVED.
const ALREADY_READ_DENY = 'Lines 1..40 of this file were already read this session. Use `token-goat section "a.ts::Heading"` to extract a part.'
const COMPACT_BOUNDARY_LINE = '{"type":"system","subtype":"compact_boundary"}'

describe('already-read claims in the corpus audit', () => {
  const roots: string[] = []
  const corpusOf = (lines: string[]): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-already-read-'))
    roots.push(dir)
    fs.mkdirSync(path.join(dir, 'C--Projects-example'))
    fs.writeFileSync(path.join(dir, 'C--Projects-example', 'session-claims.jsonl'), lines.join('\n') + '\n')
    return dir
  }

  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
  })

  it('counts a claim as true when a Read of the same path was delivered earlier in the epoch', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ transcriptsChecked: 1, transcriptsSkipped: 0, checked: 1, falseClaims: 0, examples: [] })
  })

  it('counts a claim as false when no Read of the path was delivered in the transcript', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1, examples: [{ transcript: 'session-claims.jsonl', line: 2 }] })
  })

  it('counts a claim as false when the only Read of the path came before a compaction boundary', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', 'export const a = 1\n'), COMPACT_BOUNDARY_LINE, READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1 })
  })

  it('does not let a delivered Read of another path support the claim', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/b.ts'), READ_SERVED('r1', 'export const b = 2\n'), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1 })
  })

  it('counts a small Read that quotes a divert phrase as a delivery, so a later claim is true', async () => {
    const quoted = 'Use `token-goat section "a.ts::Heading"` to extract a part.\n'
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', quoted), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
  })

  it('counts a non-error Read that quotes a deny template as a delivery, so a later claim is true', async () => {
    const quotesDeny = 'Markdown file already read this session.\n'
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', quotesDeny), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
  })

  // PROVENANCE: HAND-DERIVED. A successful Read quoting a deny (no is_error) is not a deny.
  it('does not report a successful Read that quotes a deny as a seen deny', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 0, uncheckedNoPath: 0 })
    expect(s.denyOutcomes).toEqual([])
  })

  // CAPTURE is_error shape: dbbf6b4b-2366-4086-84af-e082e79212ee.jsonl call_c70d852691fb4925aab97c1c.
  it('counts a divert marker as diverted only when its own is_error is true', async () => {
    const absent = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', ALREADY_READ_DENY)]) })
    expect(absent.readInterception.divertedByMarker).toBe(0)
    const marked = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_DENIED('r1', ALREADY_READ_DENY)]) })
    expect(marked.readInterception.divertedByMarker).toBe(1)
  })

  it('does not count an error result whose divert wording sits past its first line', async () => {
    const later = 'Read failed for a.ts.\nUse `token-goat section "a.ts::Heading"` to extract a part.'
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_DENIED('r1', later)]) })
    expect(s.readInterception.divertedByMarker).toBe(0)
  })

  it('checks only the marked claim and counts the unmarked match apart', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', ALREADY_READ_DENY), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, unmarkedMatches: 1 })
  })

  it('prints one unmarked-match line for a quoted claim and nothing extra without one', async () => {
    const quoted = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', ALREADY_READ_DENY)]) })
    expect(quoted.alreadyReadClaims.unmarkedMatches).toBe(1)
    expect(formatSessionAudit(quoted)).toContain('1 more matched the wording but carried no error marker (not counted)')
    const marked = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_DENIED('r1', ALREADY_READ_DENY)]) })
    expect(marked.alreadyReadClaims.unmarkedMatches).toBe(0)
    expect(formatSessionAudit(marked)).not.toContain('more matched the wording')
  })

  it('never records a claim deny as a delivery, whatever its size', async () => {
    const bigDeny = ALREADY_READ_DENY + ' ' + 'x'.repeat(2600)
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_DENIED('r1', bigDeny), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 2, falseClaims: 2 })
  })

  it('does not let a sidechain Read support a main-lane claim', async () => {
    const side = { isSidechain: true }
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts', side), READ_SERVED('r1', 'export const a = 1\n', side), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1 })
  })

  it('does not let a main-lane Read support a sidechain claim', async () => {
    const side = { isSidechain: true }
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', '/p/a.ts', side), READ_DENIED('r2', ALREADY_READ_DENY, side)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1 })
  })

  it('counts a compact sidecar served in place of the file as a delivery', async () => {
    // Provenance: sidecar wording FORMAT-DERIVED from src/hooks_read.ts:824 (emitter text, not a capture).
    const sidecar = 'Serving the extractive compact sidecar in place of the full file (source unchanged since the last `compact-doc` build):\n\nexport const a = 1\n'
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', sidecar), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
  })

  it('counts an unchanged-since-last-read deny as a claim, true only when that read was delivered', async () => {
    // Provenance: unchanged wording FORMAT-DERIVED from src/hooks_read.ts:132 (snapshot emitter, not a capture).
    const unchanged = 'a.ts is unchanged since last read. Use `token-goat section "a.ts::Heading"` to extract a part.'
    const held = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', unchanged)]) })
    expect(held.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
    const unheld = await auditSessionCorpus({ dir: corpusOf([READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', unchanged)]) })
    expect(unheld.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1 })
  })

  it('does not count a changed-content diff deny as a claim', async () => {
    const diff = 'Content changed since last read of a.ts. Here is what changed:\n\n```diff\n-export const a = 1\n+export const a = 2\n```\n\nUse `token-goat section "a.ts::Heading"` to extract a part.'
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', '/p/a.ts'), READ_SERVED('r2', diff)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 0, falseClaims: 0 })
  })

  it('resolves a relative Read path against the record cwd, in both directions', async () => {
    const relativeRead = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', 'a.ts', { cwd: '/p' }), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(relativeRead.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
    const relativeClaim = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', 'a.ts', { cwd: '/p' }), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(relativeClaim.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
  })

  it('keeps a Windows-form Read path as written on any host, and still joins a relative one onto a Windows cwd', async () => {
    const abs = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', 'C:\\P\\A.ts', { cwd: '/p' }), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', 'c:/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(abs.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
    const rel = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', 'A.ts', { cwd: 'C:\\P' }), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', 'c:/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(rel.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
  })

  // HAND-DERIVED: src/session_audit.ts's Privacy contract says the output never carries file paths from inside sessions, so an example names the transcript and line only.
  it('names a false-claim example by transcript and line, never by the path', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r2', '/Proj/Mixed.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims.examples).toEqual([{ transcript: 'session-claims.jsonl', line: 2 }])
    const text = formatSessionAudit(s)
    expect(text.split('\n').find((l) => l.includes('false claim:'))).toBe('  false claim: session-claims.jsonl line 2')
    expect(text).not.toContain('Mixed.ts')
  })

  it('matches a path spelled with backslashes or another case', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', 'C:\\P\\A.ts'), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', 'c:/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
  })

  it('counts a partial-range Read as delivering the file, since the match is by path', async () => {
    const ranged = JSON.stringify({ type: 'assistant', message: { id: 'msg_r1', role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/p/a.ts', offset: 1, limit: 5 } }] } })
    const s = await auditSessionCorpus({ dir: corpusOf([ranged, READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
  })

  it('does not count an errored Read as a delivery', async () => {
    const errored = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', is_error: true, content: 'File does not exist.' }] } })
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), errored, READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1 })
  })

  it('counts a claim as true when a boundary opens the transcript and the Read follows it', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([COMPACT_BOUNDARY_LINE, READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', 'export const a = 1\n'), READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 0 })
  })

  it('counts a claim as false when several compaction boundaries separate it from the Read', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r1', '/p/a.ts'), READ_SERVED('r1', 'export const a = 1\n'), COMPACT_BOUNDARY_LINE, COMPACT_BOUNDARY_LINE, READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1 })
  })

  it('names the real line of a claim that follows an unparseable line', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf(['{not json', READ_USE('r2', '/p/a.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    expect(s.alreadyReadClaims).toMatchObject({ checked: 1, falseClaims: 1, examples: [{ transcript: 'session-claims.jsonl', line: 3 }] })
  })

  it('keeps a false claim on one report line and leaves a newline-bearing path out of it', async () => {
    const s = await auditSessionCorpus({ dir: corpusOf([READ_USE('r2', '/p/a\nb.ts'), READ_DENIED('r2', ALREADY_READ_DENY)]) })
    const text = formatSessionAudit(s)
    const claimLines = text.split('\n').filter((l) => l.includes('false claim:'))
    expect(claimLines).toHaveLength(1)
    expect(text).not.toContain('b.ts')
  })

  it('says the check was skipped for a non-Claude-Code transcript and never reports zero false claims', async () => {
    const otherHost = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: ALREADY_READ_DENY } })
    const s = await auditSessionCorpus({ dir: corpusOf([otherHost, otherHost]) })
    expect(s.alreadyReadClaims).toMatchObject({ transcriptsChecked: 0, transcriptsSkipped: 1, checked: 0, falseClaims: 0 })
    expect(formatSessionAudit(s)).toContain('Already-read claims: not checked')
  })
})
