/** `pr-slice` lets the real `gh` call say what is wrong instead of probing `gh auth status` first, and reads the remote URL forms git prints for a GitHub clone. Provenance: HAND-DERIVED. The stand-in `gh` answers by its arguments; the "not logged in" text is the line `gh` prints for an unauthenticated call (HAND-DERIVED from the gh manual wording, not captured); the remote URLs are the documented git forms. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { parseGithubRepoFromRemoteUrl } from '../src/pr_slice.js'

const spawnSyncMock = vi.fn()
vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}))

async function loadModule() {
  vi.resetModules()
  return await import('../src/read_commands.js')
}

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
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
  return { stdout, stderr }
}

/** A `gh` whose `auth status` fails for a stale account while the call that matters works. */
function standInGh(prView: { status: number; stdout?: string; stderr?: string }): void {
  spawnSyncMock.mockImplementation((_cmd: string, args: string[]) => {
    if (args[0] === '--version') return { status: 0 }
    if (args[0] === 'auth') return { status: 1, stderr: 'X Failed to log in to github.com account stale-user (keyring)' }
    if (args[0] === 'pr' && args[1] === 'view') return prView
    return { status: 1, stderr: 'unexpected gh call' }
  })
}

describe('pr-slice leaves the answer to gh', () => {
  beforeEach(() => {
    spawnSyncMock.mockReset()
  })

  it('reads the pull request although `gh auth status` fails for another account', async () => {
    standInGh({ status: 0, stdout: JSON.stringify({ files: [{ path: 'src/a.ts', additions: 3, deletions: 1 }] }) })
    const { runPrSlice } = await loadModule()
    let code: number | undefined
    const { stdout, stderr } = capture(() => {
      code = runPrSlice({ pr: '42', slice: 'files', repo: 'acme/widgets' })
    })
    expect(code, stderr).toBe(0)
    expect(stdout).toContain('src/a.ts')
    expect(spawnSyncMock.mock.calls.some((c) => (c[1] as string[])[0] === 'auth')).toBe(false)
  })

  it('passes on the words gh itself prints when the call is refused', async () => {
    standInGh({ status: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' })
    const { runPrSlice } = await loadModule()
    let code: number | undefined
    const { stderr } = capture(() => {
      code = runPrSlice({ pr: '42', slice: 'files', repo: 'acme/widgets' })
    })
    expect(code).toBe(1)
    expect(stderr).toContain('gh auth login')
    expect(stderr).toContain('gh pr view failed for PR #42')
  })

  it('still says gh is not on PATH when the program is missing', async () => {
    spawnSyncMock.mockReturnValue({ status: null, error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) })
    const { runPrSlice } = await loadModule()
    let code: number | undefined
    const { stderr } = capture(() => {
      code = runPrSlice({ pr: '42', slice: 'files', repo: 'acme/widgets' })
    })
    expect(code).toBe(1)
    expect(stderr).toMatch(/gh \(GitHub CLI\) not found on PATH/)
  })
})

describe('parseGithubRepoFromRemoteUrl', () => {
  it.each([
    ['https://user@github.com/o/r.git', 'o/r'],
    ['https://user:s3cret@github.com/o/r', 'o/r'],
    ['ssh://git@github.com/o/r.git', 'o/r'],
    ['ssh://git@github.com:22/o/r.git', 'o/r'],
    ['git@github.com:o/r.git', 'o/r'],
    ['https://github.com/o/r', 'o/r'],
  ])('accepts %s', (url, slug) => {
    expect(parseGithubRepoFromRemoteUrl(url)).toBe(slug)
  })

  it.each([
    'https://github.com.evil.test/o/r.git',
    'https://evil.test/github.com/o/r',
    'https://user@github.com.evil.test/o/r',
    'https://github.com@evil.test/o/r',
    'ssh://git@github.com.evil.test/o/r.git',
    'https://evil.test/x@github.com/o/r',
  ])('rejects %s', (url) => {
    expect(parseGithubRepoFromRemoteUrl(url)).toBeNull()
  })
})
