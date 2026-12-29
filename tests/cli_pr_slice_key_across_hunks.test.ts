// Regression: a private key spread over three hunks of one file (BEGIN in the first, only body in the second, END in the third) leaves the middle hunk of `pr-slice diff:` with no marker, so it must be hidden by the markers around it. Provenance: HAND-DERIVED synthetic key, markers built from parts, gh output faked as in tests/cli_pr_slice_cut_key.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnSyncMock = vi.fn()
vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}))

const BEGIN = '-----BEGIN RSA PRIVATE ' + 'KEY-----'
const END = '-----END RSA PRIVATE ' + 'KEY-----'
const keyLine = (name: string): string => name.padEnd(64, 'A')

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

describe('pr-slice: a key spread over three hunks of one file', () => {
  beforeEach(() => spawnSyncMock.mockReset())

  it('hides the middle hunk and keeps every header', async () => {
    vi.resetModules()
    const { runPrSlice } = await import('../src/read_commands.js')
    const diff = [
      'diff --git a/src/k.ts b/src/k.ts',
      '--- a/src/k.ts',
      '+++ b/src/k.ts',
      '@@ -1,2 +1,2 @@ h1',
      ` ${BEGIN}`,
      `+${keyLine('FIRSTHUNK')}`,
      '@@ -20,2 +20,2 @@ h2',
      `-${keyLine('MIDOLD')}`,
      `+${keyLine('MIDNEW')}`,
      '@@ -39,2 +39,2 @@ h3',
      `+${keyLine('LASTHUNK')}`,
      ` ${END}`,
    ].join('\n')
    spawnSyncMock.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 0, stdout: diff })
    const text = capture(() => { runPrSlice({ pr: '42', slice: 'diff:src/k.ts', repo: 'acme/widgets' }) })
    for (const needle of ['FIRSTHUNK', 'MIDOLD', 'MIDNEW', 'LASTHUNK']) expect(text).not.toContain(needle)
    for (const header of ['@@ -1,2 +1,2 @@ h1', '@@ -20,2 +20,2 @@ h2', '@@ -39,2 +39,2 @@ h3']) expect(text).toContain(header)
  })
})
