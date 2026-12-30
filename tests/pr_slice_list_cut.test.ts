/** Case 3: `pr-slice` printed the first page of review comments (one gh api request, 30 rows) and the first 100 changed files with no sign that more existed; the json envelope reported `truncated: false`. Fixture provenance: HAND-DERIVED. The row counts are the sizes under test (30 and 100 are the cut points, 29 and 3 the control); the 30-row page size is the REST default and is unverified here (not re-read this run). Mocks the gh subprocess boundary the way cli_pr_slice_stats.test.ts does. */
import { describe, expect, it, vi, beforeEach } from 'vitest'

const spawnSyncMock = vi.fn()
vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}))

const runGitMock = vi.fn()
vi.mock('../src/util.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, runGit: (...args: unknown[]) => runGitMock(...args) }
})

async function loadRunPrSlice() {
  vi.resetModules()
  const readCommands = await import('../src/read_commands.js')
  return readCommands.runPrSlice
}

function reviewComments(count: number): unknown[] {
  return Array.from({ length: count }, (_, i) => ({
    path: 'src/a.ts',
    line: i + 1,
    user: { login: 'reviewer' },
    body: `note ${i}`,
    created_at: '2026-01-01T00:00:00Z',
  }))
}

function changedFiles(count: number): unknown[] {
  return Array.from({ length: count }, (_, i) => ({ path: `src/f${i}.ts`, additions: 1, deletions: 0 }))
}

/** Answers `gh auth status` with success and every other gh call with `payload` as its stdout. */
function mockGh(payload: unknown): void {
  spawnSyncMock.mockImplementation((_bin: string, args: readonly string[]) => {
    if (args[0] === 'auth') return { status: 0 }
    return { status: 0, stdout: JSON.stringify(payload) }
  })
}

type RunPrSlice = Awaited<ReturnType<typeof loadRunPrSlice>>

function runCapturingStdout(runPrSlice: RunPrSlice, opts: Parameters<RunPrSlice>[0]): { code: number; out: string } {
  const chunks: string[] = []
  const origOut = process.stdout.write.bind(process.stdout)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (chunk: string) => {
    chunks.push(String(chunk))
    return true
  }
  try {
    const code = runPrSlice(opts)
    return { code, out: chunks.join('') }
  } finally {
    process.stdout.write = origOut
  }
}

describe('pr-slice says when a list is cut (Case 3)', () => {
  beforeEach(() => {
    spawnSyncMock.mockReset()
    runGitMock.mockReset()
  })

  it('text comments names the cut when the first page is full', async () => {
    const runPrSlice = await loadRunPrSlice()
    mockGh(reviewComments(100))
    const { code, out } = runCapturingStdout(runPrSlice, { pr: '42', slice: 'comments', repo: 'acme/widgets' })
    expect(code).toBe(0)
    expect(out).toMatch(/first 100 review comments; the list may be longer/)
  })

  it('json comments sets truncated when the first page is full', async () => {
    const runPrSlice = await loadRunPrSlice()
    mockGh(reviewComments(100))
    const { code, out } = runCapturingStdout(runPrSlice, { pr: '42', slice: 'comments', repo: 'acme/widgets', json: true })
    expect(code).toBe(0)
    expect(JSON.parse(out).truncated).toBe(true)
  })

  it('text files names the cut at 100 changed files', async () => {
    const runPrSlice = await loadRunPrSlice()
    mockGh({ files: changedFiles(100) })
    const { code, out } = runCapturingStdout(runPrSlice, { pr: '42', slice: 'files', repo: 'acme/widgets' })
    expect(code).toBe(0)
    expect(out).toMatch(/first 100 changed files; the list may be longer/)
  })

  it('json files sets truncated at 100 changed files', async () => {
    const runPrSlice = await loadRunPrSlice()
    mockGh({ files: changedFiles(100) })
    const { code, out } = runCapturingStdout(runPrSlice, { pr: '42', slice: 'files', repo: 'acme/widgets', json: true })
    expect(code).toBe(0)
    expect(JSON.parse(out).truncated).toBe(true)
  })

  it('a list under the cut says nothing about a cut', async () => {
    const runPrSlice = await loadRunPrSlice()
    mockGh(reviewComments(29))
    const comments = runCapturingStdout(runPrSlice, { pr: '42', slice: 'comments', repo: 'acme/widgets', json: true })
    expect(comments.code).toBe(0)
    expect(JSON.parse(comments.out).truncated).toBe(false)
    expect(comments.out).not.toMatch(/may be longer/)

    mockGh({ files: changedFiles(3) })
    const files = runCapturingStdout(runPrSlice, { pr: '42', slice: 'files', repo: 'acme/widgets' })
    expect(files.code).toBe(0)
    expect(files.out).not.toMatch(/may be longer/)
  })
})
