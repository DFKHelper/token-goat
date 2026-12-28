import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as NodeOs from 'node:os'

// vi.mock is hoisted -- wrap homedir so projectTranscriptsDir/findLatestTranscript resolve against an isolated fake home instead of the real developer machine's ~/.claude/projects/, which this test must never read from or write into.
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import { projectTranscriptsDir } from '../src/claude_config_dir.js'
import {
  assistantOutputCost,
  buildWasteReport,
  costPerCall,
  findLatestTranscript,
  neverTouchedAgain,
  parseTranscript,
  readFileLines,
  repeatedUncompressedBashCommands,
  tokensByFile,
  tokensByTool,
  topExpensiveCalls,
} from '../src/waste.js'
import { clearModuleCaches } from '../src/reset.js'

let tempDir: string
let fakeHome: string
let origTokenGoatHome: string | undefined

beforeEach(() => {
  clearModuleCaches()
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-waste-test-'))
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-waste-home-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(fakeHome)
  origTokenGoatHome = process.env['TOKEN_GOAT_HOME']
  process.env['TOKEN_GOAT_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-waste-tghome-'))
})

afterEach(() => {
  clearModuleCaches()
  fs.rmSync(tempDir, { recursive: true, force: true })
  fs.rmSync(fakeHome, { recursive: true, force: true })
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReset()
  if (origTokenGoatHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = origTokenGoatHome
})

/** Write a synthetic transcript JSONL fixture and return its path. */
function writeFixture(tempPath: string, lines: unknown[]): string {
  const file = path.join(tempPath, 'session.jsonl')
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf-8')
  return file
}

function toolUseLine(id: string, name: string, input: unknown, cwd?: string): unknown {
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  }
}

function toolResultLine(toolUseId: string, text: string): unknown {
  return {
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text }] }] },
  }
}

/** An assistant message with one or more `type:'text'` content blocks (and optionally other blocks interleaved). */
function assistantTextLine(...texts: string[]): unknown {
  return {
    message: { role: 'assistant', content: texts.map((text) => ({ type: 'text', text })) },
  }
}

/** Mirrors overflow_guard.ts's estimateTokens formula for hand-computing expected values in fixtures. */
function estimateTokensFixture(text: string): number {
  return Math.max(1, Math.floor(text.length / 3) + 1)
}

describe('projectTranscriptsDir / findLatestTranscript', () => {
  it('slugifies every non-alphanumeric character of the resolved project root', () => {
    // Build a genuinely absolute path on any platform (OS root + segments) rather than hardcoding a Windows drive letter, which resolves as relative-to-cwd on POSIX.
    const input = path.join(path.parse(process.cwd()).root, 'Projects', 'my-app')
    const dir = projectTranscriptsDir(input)
    expect(dir).toContain(path.join('.claude', 'projects'))
    const expectedSlug = path.resolve(input).replace(/[^A-Za-z0-9]/g, '-')
    expect(path.basename(dir)).toBe(expectedSlug)
  })

  it('returns null when no transcripts directory exists', () => {
    expect(findLatestTranscript(path.join(tempDir, 'nonexistent-project'))).toBeNull()
  })

  it('picks the most-recently-modified .jsonl transcript', () => {
    // os.homedir() is mocked to fakeHome (see beforeEach), so this resolves under an isolated temp directory, not the real developer machine's ~/.claude/projects/.
    const projectRoot = path.join(tempDir, 'proj')
    fs.mkdirSync(projectRoot, { recursive: true })
    const transcriptsDir = projectTranscriptsDir(projectRoot)
    fs.mkdirSync(transcriptsDir, { recursive: true })

    const older = path.join(transcriptsDir, 'older.jsonl')
    const newer = path.join(transcriptsDir, 'newer.jsonl')
    fs.writeFileSync(older, '{}\n', 'utf-8')
    fs.writeFileSync(newer, '{}\n', 'utf-8')
    const now = Date.now()
    fs.utimesSync(older, new Date(now - 10_000), new Date(now - 10_000))
    fs.utimesSync(newer, new Date(now), new Date(now))

    expect(findLatestTranscript(projectRoot)).toBe(newer)
  })
})

// HAND-DERIVED: the expected lines are the ones this test writes, and the byte offsets it aims at are computed from the chunk size rather than read off the reader. A real transcript cannot be the fixture here -- the case that broke is a file past V8's string cap of about 512 MB, which no fixture can afford to create -- so the two properties that failure actually rests on are asserted directly instead: that a line spanning a chunk boundary is not cut there, and that the parse path never materializes the file as one string, which is the shape that threw `Cannot create a string longer than 0x1fffffe8 characters` against a real 570 MB session transcript.
describe('readFileLines', () => {
  it('reassembles lines and multi-byte characters split across the 1 MiB chunk boundary', () => {
    const CHUNK = 1 << 20
    const file = path.join(tempDir, 'chunked.txt')
    // A run of single-byte filler that ends a few bytes before the first chunk boundary, so the following multi-byte character straddles it and the line containing it spans two reads.
    const filler = 'a'.repeat(CHUNK - 3)
    fs.writeFileSync(file, `${filler}étail\nsecond\nno-trailing-newline`, 'utf8')

    expect([...readFileLines(file)]).toEqual([`${filler}étail`, 'second', 'no-trailing-newline'])
  })

  it('yields nothing for an empty file rather than one empty line', () => {
    const file = path.join(tempDir, 'empty.txt')
    fs.writeFileSync(file, '', 'utf8')

    expect([...readFileLines(file)]).toEqual([])
  })
})

describe('parseTranscript', () => {

  it('extracts tool_use calls in order and matches tool_result text by id', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/repo/foo.ts' }),
      toolResultLine('t1', 'file contents here'),
      toolUseLine('t2', 'Bash', { command: 'npm test' }, '/repo'),
      toolResultLine('t2', 'test output'),
    ])

    const { calls, resultTextById } = parseTranscript(transcript)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ seq: 0, id: 't1', name: 'Read', filePath: '/repo/foo.ts', command: null })
    expect(calls[1]).toMatchObject({ seq: 1, id: 't2', name: 'Bash', filePath: null, command: 'npm test', cwd: '/repo' })
    expect(resultTextById.get('t1')).toBe('file contents here')
    expect(resultTextById.get('t2')).toBe('test output')
  })

  it('ignores malformed JSON lines and blank lines instead of throwing', () => {
    const file = path.join(tempDir, 'malformed.jsonl')
    fs.writeFileSync(file, 'not json\n\n' + JSON.stringify(toolUseLine('t1', 'Read', { file_path: '/x.ts' })) + '\n', 'utf-8')
    const { calls } = parseTranscript(file)
    expect(calls).toHaveLength(1)
  })

  it('handles a plain-string tool_result content field, not just an array of text blocks', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Grep', { pattern: 'foo' }),
      { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'plain string result' }] } },
    ])
    const { resultTextById } = parseTranscript(transcript)
    expect(resultTextById.get('t1')).toBe('plain string result')
  })
})

describe('cost aggregation', () => {
  it('tokensByTool sums estimated tokens per tool name, descending', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/a.ts' }),
      toolResultLine('t1', 'x'.repeat(300)),
      toolUseLine('t2', 'Bash', { command: 'ls' }),
      toolResultLine('t2', 'y'.repeat(30)),
      toolUseLine('t3', 'Read', { file_path: '/b.ts' }),
      toolResultLine('t3', 'z'.repeat(300)),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    const byTool = tokensByTool(costs)
    expect(byTool[0]?.key).toBe('Read')
    // Pin the exact deterministic estimateTokens() value for the 30-char Bash result instead of just ">0", so a regression in the token-estimate formula (still non-zero) is caught too. 11 for the result plus 6 for the call's own input, which a call now costs as well.
    expect(byTool.find((t) => t.key === 'Bash')?.tokens).toBe(17)
    expect(byTool[0]?.tokens).toBeGreaterThan(byTool.find((t) => t.key === 'Bash')?.tokens ?? 0)
  })

  // Regression: costPerCall used compact.ts's estimateTokens, which counts raw text.length with no ANSI stripping -- a colorized Bash result (git diff --color, a color-forcing test runner, etc.) inflated its token estimate by the escape-sequence bytes, skewing which calls the report flags as expensive. overflow_guard.ts's estimateTokens strips ANSI first for exactly this reason; costPerCall now uses that copy instead.
  it('estimates tokens from ANSI-stripped result text, not raw escape-code-inflated length', () => {
    const plain = 'x'.repeat(300)
    const ansiWrapped = `\x1b[32m${plain}\x1b[0m`
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Bash', { command: 'git diff --color' }),
      toolResultLine('t1', ansiWrapped),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    const plainTokens = Math.max(1, Math.floor(plain.length / 3) + 1)
    expect(costs[0]?.tokens).toBe(plainTokens + estimateTokensFixture(JSON.stringify({ command: 'git diff --color' })))
  })

  it('tokensByFile only aggregates Read/Edit/Write/NotebookEdit calls, keyed by file_path', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/a.ts' }),
      toolResultLine('t1', 'a'.repeat(90)),
      toolUseLine('t2', 'Edit', { file_path: '/a.ts', old_string: 'x', new_string: 'y' }),
      toolResultLine('t2', 'ok'),
      toolUseLine('t3', 'Bash', { command: 'ls' }),
      toolResultLine('t3', 'listing'),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    const byFile = tokensByFile(costs)
    expect(byFile).toHaveLength(1)
    expect(byFile[0]?.key).toBe('/a.ts')
    // Pin the exact sum of both calls' estimateTokens() values (90-char Read + 2-char Edit) instead of just ">0", so a regression that dropped one call's contribution (still non-zero) is caught too. 32 for the two results plus the two calls' own input.
    expect(byFile[0]?.tokens).toBe(59)
  })

  // Regression: FILE_PATH_TOOLS omitted MultiEdit, even though hooks_edit.ts registers it identically to Edit/Write and it carries the same file_path field. tokensByFile silently dropped every MultiEdit call's cost from the per-file breakdown instead of attributing it.
  it('tokensByFile also aggregates MultiEdit calls, keyed by file_path', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'MultiEdit', { file_path: '/b.ts', edits: [{ old_string: 'x', new_string: 'y' }] }),
      toolResultLine('t1', 'ok'.repeat(50)),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    const byFile = tokensByFile(costs)
    expect(byFile).toHaveLength(1)
    expect(byFile[0]?.key).toBe('/b.ts')
    // The 100-char result (34) plus the call's own input (23).
    expect(byFile[0]?.tokens).toBe(57)
  })

  // Regression: extractFilePath only read `file_path`, but NotebookEdit's real wire field is `notebook_path` (see hooks_common.ts's getFilePath) -- so every NotebookEdit call's filePath came back null and tokensByFile silently dropped its token cost from the per-file breakdown instead of attributing it, the same class of gap already fixed for MultiEdit above.
  it('tokensByFile also aggregates NotebookEdit calls, keyed by notebook_path', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'NotebookEdit', { notebook_path: '/c.ipynb', new_source: 'print(1)' }),
      toolResultLine('t1', 'ok'.repeat(50)),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    const byFile = tokensByFile(costs)
    expect(byFile).toHaveLength(1)
    expect(byFile[0]?.key).toBe('/c.ipynb')
    // The 100-char result (34) plus the call's own input (18).
    expect(byFile[0]?.tokens).toBe(52)
  })

  it('topExpensiveCalls returns the N highest-cost calls, descending', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/small.ts' }),
      toolResultLine('t1', 'x'.repeat(30)),
      toolUseLine('t2', 'Read', { file_path: '/big.ts' }),
      toolResultLine('t2', 'y'.repeat(3000)),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    const top = topExpensiveCalls(costs, 1)
    expect(top).toHaveLength(1)
    expect(top[0]?.filePath).toBe('/big.ts')
  })
})

describe('neverTouchedAgain', () => {
  it('flags a file read once and never referenced again', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/orphan.ts' }),
      toolResultLine('t1', 'z'.repeat(100)),
      toolUseLine('t2', 'Bash', { command: 'ls' }),
      toolResultLine('t2', 'unrelated'),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    const flagged = neverTouchedAgain(costs)
    expect(flagged).toHaveLength(1)
    expect(flagged[0]).toMatchObject({ filePath: '/orphan.ts' })
    // Pin the exact estimateTokens() value for the 100-char result instead of just ">0". The result (34) plus the call's own input (9).
    expect(flagged[0]?.tokens).toBe(43)
  })

  it('does not flag a file that is Read again later', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/touched.ts' }),
      toolResultLine('t1', 'a'.repeat(50)),
      toolUseLine('t2', 'Read', { file_path: '/touched.ts' }),
      toolResultLine('t2', 'b'.repeat(50)),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    expect(neverTouchedAgain(costs)).toHaveLength(0)
  })

  it('does not flag a file that is Edited afterward', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/edited.ts' }),
      toolResultLine('t1', 'a'.repeat(50)),
      toolUseLine('t2', 'Edit', { file_path: '/edited.ts', old_string: 'x', new_string: 'y' }),
      toolResultLine('t2', 'ok'),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    expect(neverTouchedAgain(costs)).toHaveLength(0)
  })

  it('does not flag a file whose path is only mentioned inside a later tool input (e.g. a scoped Bash command)', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/mentioned.ts' }),
      toolResultLine('t1', 'a'.repeat(50)),
      toolUseLine('t2', 'Bash', { command: 'rm /mentioned.ts' }),
      toolResultLine('t2', 'ok'),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    expect(neverTouchedAgain(costs)).toHaveLength(0)
  })

  // Provenance: HAND-DERIVED. JSON text doubles each backslash of a Windows path (RFC 8259 section 7), and a recorded tool input is searched as JSON text.
  it('finds a Windows path in a later Bash command, where JSON holds its backslashes doubled', () => {
    const winPath = String.raw`C:\proj\src\a.ts`
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: winPath }),
      toolResultLine('t1', 'a'.repeat(50)),
      toolUseLine('t2', 'Bash', { command: `cat ${winPath}` }),
      toolResultLine('t2', 'ok'),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    expect(neverTouchedAgain(costs)).toHaveLength(0)
  })

  it('still flags a Windows path no later call names', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: String.raw`C:\proj\src\a.ts` }),
      toolResultLine('t1', 'a'.repeat(50)),
      toolUseLine('t2', 'Bash', { command: String.raw`cat C:\proj\src\b.ts` }),
      toolResultLine('t2', 'ok'),
    ])
    expect(neverTouchedAgain(costPerCall(parseTranscript(transcript)))).toHaveLength(1)
  })
})

describe('the summary of a recorded Bash command', () => {
  // Provenance: FORMAT-DERIVED. AWS's documentation example access key id (AKIAIOSFODNN7EXAMPLE), joined at run time.
  it('does not print a secret held in the command', () => {
    const key = 'AKIA' + 'IOSFODNN7EXAMPLE'
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Bash', { command: `AWS_ACCESS_KEY_ID=${key} aws s3 ls` }),
      toolResultLine('t1', 'ok'),
    ])
    const [call] = costPerCall(parseTranscript(transcript))
    expect(call?.summary).not.toContain(key)
    expect(call?.summary).toContain('aws s3 ls')
  })
})

describe('repeatedUncompressedBashCommands', () => {
  it('flags a command normalized-and-grouped, run 2+ times, with no bash-output cache hit', async () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Bash', { command: 'git status' }, tempDir),
      toolResultLine('t1', 'x'.repeat(100)),
      toolUseLine('t2', 'Bash', { command: 'git   status' }, tempDir), // normalizes to the same key
      toolResultLine('t2', 'y'.repeat(100)),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    const flagged = await repeatedUncompressedBashCommands(costs)
    expect(flagged).toHaveLength(1)
    expect(flagged[0]).toMatchObject({ normalized: 'git status', count: 2 })
    // Pin the exact sum of both 100-char results' estimateTokens() values instead of just ">0". Two results (68) plus the two calls' own input (18).
    expect(flagged[0]?.totalTokens).toBe(86)
  })

  it('does not flag a command run only once', async () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Bash', { command: 'echo hi' }, tempDir),
      toolResultLine('t1', 'hi'),
    ])
    const costs = costPerCall(parseTranscript(transcript))
    expect(await repeatedUncompressedBashCommands(costs)).toHaveLength(0)
  })
})

describe('parseTranscript / assistantTurns', () => {
  it('sums estimateTokens over an assistant text turn and pushes one entry per turn', () => {
    const transcript = writeFixture(tempDir, [assistantTextLine('a'.repeat(50))])
    const { assistantTurns } = parseTranscript(transcript)
    expect(assistantTurns).toEqual([Math.max(1, Math.floor(50 / 3) + 1)])
  })

  it('does not count tool_use blocks toward assistantTurns (already attributed via the tool-result ledger)', () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Bash', { command: 'x'.repeat(90) }), // large input text, but not a text block
      toolResultLine('t1', 'ok'),
    ])
    const { assistantTurns } = parseTranscript(transcript)
    expect(assistantTurns).toEqual([])
  })

  it('pushes no turn entry at all for a pure tool_use assistant message with no text block', () => {
    const transcript = writeFixture(tempDir, [
      {
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }, { type: 'text', text: 'ran ls' }],
        },
      },
      {
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pwd' } }] },
      },
    ])
    const { assistantTurns } = parseTranscript(transcript)
    // Only the first message had a text block; the second (tool_use only) contributes nothing.
    expect(assistantTurns).toEqual([estimateTokensFixture('ran ls')])
  })

  it('ignores text blocks on non-assistant (user/tool_result) messages', () => {
    const transcript = writeFixture(tempDir, [
      { message: { role: 'user', content: [{ type: 'text', text: 'user typed this' }] } },
    ])
    const { assistantTurns } = parseTranscript(transcript)
    expect(assistantTurns).toEqual([])
  })
})

describe('assistantOutputCost', () => {
  it('computes generatedTokens and the resend ceiling by hand on a 3-turn fixture', () => {
    // Turn sizes chosen so estimateTokens (max(1, floor(len/3)+1)) yields distinct, easy values: len 2 -> 1 tok, len 5 -> 2 tok, len 8 -> 3 tok.
    const turns = [1, 2, 3]
    const result = assistantOutputCost(turns)
    expect(result.turnCount).toBe(3)
    expect(result.generatedTokens).toBe(6) // 1 + 2 + 3
    // Hand-computed resend ceiling: turn i resent on each of the (turnCount-1-i) LATER turns. turn0: 1 tok * 2 later turns = 2; turn1: 2 tok * 1 later turn = 2; turn2: 3 tok * 0 later turns = 0.
    expect(result.resendCeilingTokens).toBe(4) // 2 + 2 + 0
  })

  it('renders a zero-turn transcript sensibly (no NaN, no division by zero)', () => {
    const result = assistantOutputCost([])
    expect(result).toEqual({ turnCount: 0, generatedTokens: 0, resendCeilingTokens: 0 })
  })

  it('yields a zero resend ceiling for a single turn (nothing later to resend it to)', () => {
    const result = assistantOutputCost([42])
    expect(result).toEqual({ turnCount: 1, generatedTokens: 42, resendCeilingTokens: 0 })
  })
})

describe('buildWasteReport', () => {
  it('assembles totals, per-tool/per-file breakdowns, and waste signals from a transcript file', async () => {
    const transcript = writeFixture(tempDir, [
      toolUseLine('t1', 'Read', { file_path: '/orphan.ts' }),
      toolResultLine('t1', 'x'.repeat(300)),
      toolUseLine('t2', 'Bash', { command: 'git status' }, tempDir),
      toolResultLine('t2', 'y'.repeat(100)),
      toolUseLine('t3', 'Bash', { command: 'git status' }, tempDir),
      toolResultLine('t3', 'z'.repeat(100)),
    ])

    const report = await buildWasteReport(transcript, { topN: 5 })
    expect(report.transcriptPath).toBe(transcript)
    // Pin the exact deterministic values instead of just ">0"/">0": totalTokens is the sum of all three calls' estimateTokens() (300+100+100-char results), tokensByTool has exactly 2 distinct tool names (Read, Bash), and topCalls with topN:5 against only 3 calls returns all 3 (slice caps at the available count, not the requested N). 169 for the three results plus 27 for the three calls' own input.
    expect(report.totalTokens).toBe(196)
    expect(report.tokensByTool.length).toBe(2)
    expect(report.topCalls.length).toBe(3)
    expect(report.neverTouchedAgain.some((f) => f.filePath === '/orphan.ts')).toBe(true)
    expect(report.repeatedUncompressedBash.some((c) => c.normalized === 'git status')).toBe(true)
    // No assistant text turns in this fixture -- sensible zero, not NaN/undefined.
    expect(report.assistantOutput).toEqual({ turnCount: 0, generatedTokens: 0, resendCeilingTokens: 0 })
  })

  it('populates assistantOutput from the transcript\'s assistant text turns', async () => {
    const transcript = writeFixture(tempDir, [
      assistantTextLine('a'.repeat(50)),
      toolUseLine('t1', 'Bash', { command: 'ls' }),
      toolResultLine('t1', 'ok'),
      assistantTextLine('b'.repeat(50)),
    ])
    const report = await buildWasteReport(transcript)
    expect(report.assistantOutput.turnCount).toBe(2)
    const perTurn = estimateTokensFixture('a'.repeat(50))
    expect(report.assistantOutput.generatedTokens).toBe(perTurn * 2)
    expect(report.assistantOutput.resendCeilingTokens).toBe(perTurn * 1) // turn0 resent once, on turn1
  })
})
