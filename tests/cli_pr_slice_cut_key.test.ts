// Regression: `token-goat pr-slice` redacted a diff, a review comment and a description with redactSecrets, which hides a private key only when BOTH markers are in the text. Every piece it prints is a cut (a hunk, a quoted diff_hunk, a comment body), so a start marker with body lines and no end marker, or body lines and an end marker with no start, printed the key material. Each comment body, each diff_hunk and each hunk of the diff is now redacted alone, so one cut piece cannot hide a clean neighbour either. Provenance: the gh payload shape (path, line, body, diff_hunk, user.login, created_at) is FORMAT-DERIVED from GitHub's REST "list review comments for a pull request" response, as src/pr_slice.ts reads it; the marker lines follow RFC 7468 and are built from parts at run time; the expected survivors are HAND-DERIVED.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnSyncMock = vi.fn()
vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}))

async function loadModule() {
  vi.resetModules()
  return await import('../src/read_commands.js')
}

function capture(fn: () => void): string {
  let stdout = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = () => true
  try {
    fn()
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
  return stdout
}

const GH_OK = { status: 0 }
const BEGIN = '-----BEGIN RSA PRIVATE ' + 'KEY-----'
const END = '-----END RSA PRIVATE ' + 'KEY-----'
const keyLine = (name: string, i: number): string => `${name}${i}`.padEnd(64, 'A')

function fakeGh(payload: string): void {
  spawnSyncMock.mockReset()
  spawnSyncMock.mockReturnValueOnce(GH_OK).mockReturnValueOnce(GH_OK).mockReturnValueOnce({ status: 0, stdout: payload })
}

function twoHunkDiff(first: string[]): string {
  return [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,4 @@ firstContext',
    ...first,
    '@@ -40,2 +41,3 @@ secondContext',
    ' kept_context',
    '+SECOND_HUNK_ADDED_LINE',
  ].join('\n')
}

describe('pr-slice: a cut key in one hunk stays in that hunk', () => {
  beforeEach(() => spawnSyncMock.mockReset())

  const cuts: Array<[string, string[], string]> = [
    ['a start marker and body lines with no end', [' ctx_before', `+${BEGIN}`, `+${keyLine('CUTSTART', 0)}`, `+${keyLine('CUTSTART', 1)}`], 'CUTSTART'],
    ['body lines and an end marker with no start', [`+${keyLine('CUTEND', 0)}`, `+${keyLine('CUTEND', 1)}`, `+${END}`, ' ctx_after'], 'CUTEND'],
  ]

  for (const [label, hunk, needle] of cuts) {
    it(`text: the diff slice hides ${label}, keeps both hunk headers and the second hunk`, async () => {
      const { runPrSlice } = await loadModule()
      fakeGh(twoHunkDiff(hunk))
      const text = capture(() => { runPrSlice({ pr: '42', slice: 'diff:src/a.ts', repo: 'acme/widgets' }) })
      expect(text).not.toContain(needle)
      expect(text).toContain('@@ -1,3 +1,4 @@ firstContext')
      expect(text).toContain('@@ -40,2 +41,3 @@ secondContext')
      expect(text).toContain('SECOND_HUNK_ADDED_LINE')
      expect(text).toContain('diff --git a/src/a.ts b/src/a.ts')
    })

    it(`json: the diff slice hides ${label}, keeps both hunk headers and the second hunk`, async () => {
      const { runPrSlice } = await loadModule()
      fakeGh(twoHunkDiff(hunk))
      const text = capture(() => { runPrSlice({ pr: '42', slice: 'diff:src/a.ts', repo: 'acme/widgets', json: true }) })
      expect(text).not.toContain(needle)
      expect(text).toContain('@@ -1,3 +1,4 @@ firstContext')
      expect(text).toContain('@@ -40,2 +41,3 @@ secondContext')
      expect(text).toContain('SECOND_HUNK_ADDED_LINE')
    })
  }

  it('a whole key in a hunk is still hidden and a hunk with no marker is unchanged', async () => {
    const { runPrSlice } = await loadModule()
    fakeGh(twoHunkDiff([`+${BEGIN}`, `+${keyLine('WHOLEKEY', 0)}`, `+${END}`]))
    const text = capture(() => { runPrSlice({ pr: '42', slice: 'diff:src/a.ts', repo: 'acme/widgets' }) })
    expect(text).not.toContain('WHOLEKEY')
    expect(text).toContain('SECOND_HUNK_ADDED_LINE')
  })
})

describe('pr-slice: comments and description', () => {
  beforeEach(() => spawnSyncMock.mockReset())

  const comments = (cutHunk: string[], cutBody: string[]): string =>
    JSON.stringify([
      { path: 'src/a.ts', line: 3, body: cutBody.join('\n'), diff_hunk: cutHunk.join('\n'), user: { login: 'reviewer1' }, created_at: '2026-01-01T00:00:00Z' },
      { path: 'src/b.ts', line: 9, body: 'CLEAN_SECOND_BODY', diff_hunk: '@@ -1 +1 @@\n+CLEAN_SECOND_HUNK', user: { login: 'reviewer2' }, created_at: '2026-01-02T00:00:00Z' },
    ])

  it('json: a cut diff_hunk is hidden and the second comment stays readable (start marker)', async () => {
    const { runPrSlice } = await loadModule()
    fakeGh(comments(['@@ -1,3 +1,4 @@', ' ctx', `+${BEGIN}`, `+${keyLine('HUNKSTART', 0)}`], ['fine body']))
    const text = capture(() => { runPrSlice({ pr: '42', slice: 'comments', repo: 'acme/widgets', json: true }) })
    expect(text).not.toContain('HUNKSTART')
    expect(text).toContain('CLEAN_SECOND_BODY')
    expect(text).toContain('CLEAN_SECOND_HUNK')
    expect(text).toContain('fine body')
  })

  it('json: a cut diff_hunk is hidden and the second comment stays readable (end marker)', async () => {
    const { runPrSlice } = await loadModule()
    fakeGh(comments(['@@ -1,3 +1,4 @@', `+${keyLine('HUNKEND', 0)}`, `+${END}`, ' ctx'], ['fine body']))
    const text = capture(() => { runPrSlice({ pr: '42', slice: 'comments', repo: 'acme/widgets', json: true }) })
    expect(text).not.toContain('HUNKEND')
    expect(text).toContain('CLEAN_SECOND_BODY')
    expect(text).toContain('CLEAN_SECOND_HUNK')
  })

  it('text: a comment body with a lone start marker is hidden and the second comment stays readable', async () => {
    const { runPrSlice } = await loadModule()
    fakeGh(comments(['@@ -1 +1 @@', '+x'], ['see below', BEGIN, keyLine('BODYSTART', 0)]))
    const text = capture(() => { runPrSlice({ pr: '42', slice: 'comments', repo: 'acme/widgets' }) })
    expect(text).not.toContain('BODYSTART')
    expect(text).toContain('see below')
    expect(text).toContain('CLEAN_SECOND_BODY')
  })

  it('json: a comment body with a lone end marker is hidden and the second comment stays readable', async () => {
    const { runPrSlice } = await loadModule()
    fakeGh(comments(['@@ -1 +1 @@', '+x'], [keyLine('BODYEND', 0), END, 'after text']))
    const text = capture(() => { runPrSlice({ pr: '42', slice: 'comments', repo: 'acme/widgets', json: true }) })
    expect(text).not.toContain('BODYEND')
    expect(text).toContain('after text')
    expect(text).toContain('CLEAN_SECOND_BODY')
  })

  for (const json of [false, true]) {
    it(`${json ? 'json' : 'text'}: a description body with a lone start marker is hidden and the title stays readable`, async () => {
      const { runPrSlice } = await loadModule()
      fakeGh(JSON.stringify({
        number: 42, title: 'TITLE_STAYS', body: ['intro line', BEGIN, keyLine('DESCSTART', 0)].join('\n'), author: { login: 'a' },
        state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'x', url: 'https://github.com/acme/widgets/pull/42',
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
      }))
      const text = capture(() => { runPrSlice({ pr: '42', slice: 'description', repo: 'acme/widgets', ...(json ? { json: true } : {}) }) })
      expect(text).not.toContain('DESCSTART')
      expect(text).toContain('TITLE_STAYS')
      expect(text).toContain('intro line')
    })
  }
})
