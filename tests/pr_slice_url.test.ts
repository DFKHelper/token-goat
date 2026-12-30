/** pr-slice accepts the pull request URL its help text promises, takes the repository and number from it, and refuses another host or a URL that disagrees with --repo. Provenance: HAND-DERIVED (URL forms written here from GitHub's /owner/name/pull/N shape; the gh calls are mocked at node:child_process like cli_pr_slice_stats.test.ts). */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnSyncMock = vi.fn()
vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}))

const GH_OK = { status: 0 }
const FILES_OK = { status: 0, stdout: JSON.stringify({ files: [{ path: 'src/a.ts', additions: 3, deletions: 1 }] }) }

async function runSlice(pr: string, repo?: string): Promise<{ code: number; stderr: string }> {
  vi.resetModules()
  const { runPrSlice } = await import('../src/read_commands.js')
  let stderr = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = () => true
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = (s: string) => {
    stderr += s
    return true
  }
  let code: number
  try {
    code = runPrSlice({ pr, slice: 'files', ...(repo !== undefined ? { repo } : {}) })
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
  return { code, stderr }
}

function viewArgv(): string[] | undefined {
  const call = spawnSyncMock.mock.calls.find((c) => Array.isArray(c[1]) && (c[1] as string[])[0] === 'pr' && (c[1] as string[])[1] === 'view')
  return call?.[1] as string[] | undefined
}

describe('pr-slice with a pull request URL', () => {
  beforeEach(() => {
    spawnSyncMock.mockReset()
    spawnSyncMock.mockReturnValueOnce(GH_OK).mockReturnValueOnce(GH_OK).mockReturnValue(FILES_OK)
  })

  it('takes the repository and number from the URL, with no --repo', async () => {
    const r = await runSlice('https://github.com/acme/widgets/pull/123')
    expect(r.code, r.stderr).toBe(0)
    expect(viewArgv()).toEqual(['pr', 'view', '123', '--repo', 'acme/widgets', '--json', 'files'])
  })

  it('accepts a tail after the number: a sub-page, a query and a fragment', async () => {
    for (const tail of ['/files', '/commits/abc', '?diff=split', '#discussion_r1']) {
      spawnSyncMock.mockReset()
      spawnSyncMock.mockReturnValueOnce(GH_OK).mockReturnValueOnce(GH_OK).mockReturnValue(FILES_OK)
      const r = await runSlice(`https://github.com/acme/widgets/pull/7${tail}`)
      expect(r.code, `${tail}: ${r.stderr}`).toBe(0)
      expect(viewArgv()?.slice(2, 5)).toEqual(['7', '--repo', 'acme/widgets'])
    }
  })

  it('accepts a --repo that names the same repository in another case', async () => {
    const r = await runSlice('https://github.com/Acme/Widgets/pull/5', 'acme/widgets')
    expect(r.code, r.stderr).toBe(0)
  })

  it('refuses another host, naming it, and starts no gh', async () => {
    for (const url of ['https://gitlab.com/acme/widgets/pull/1', 'https://github.com.evil.example/acme/widgets/pull/1']) {
      const r = await runSlice(url)
      expect(r.code).toBe(1)
      expect(r.stderr).toContain(new URL(url).host)
      expect(r.stderr).toContain('github.com')
    }
    expect(spawnSyncMock).not.toHaveBeenCalled()
  })

  it('reads an upper-case scheme and a www host as the same site', async () => {
    for (const url of ['HTTPS://github.com/o/r/pull/5', 'Http://GitHub.com/o/r/pull/5', 'https://www.github.com/o/r/pull/5']) {
      spawnSyncMock.mockReset()
      spawnSyncMock.mockReturnValueOnce(GH_OK).mockReturnValueOnce(GH_OK).mockReturnValue(FILES_OK)
      const r = await runSlice(url)
      expect(r.code, `${url}: ${r.stderr}`).toBe(0)
      expect(viewArgv()?.slice(2, 5)).toEqual(['5', '--repo', 'o/r'])
    }
  })

  it('still refuses a look-alike of www.github.com as another host', async () => {
    for (const url of ['https://www.github.com.evil.test/o/r/pull/5', 'https://wwwgithub.com/o/r/pull/5', 'https://gitlab.com/o/r/pull/5']) {
      const r = await runSlice(url)
      expect(r.code, url).toBe(1)
      expect(r.stderr).toContain(new URL(url).host)
    }
    expect(spawnSyncMock).not.toHaveBeenCalled()
  })

  it('refuses a URL that disagrees with --repo, naming both', async () => {
    const r = await runSlice('https://github.com/acme/widgets/pull/9', 'other/thing')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('acme/widgets')
    expect(r.stderr).toContain('other/thing')
    expect(spawnSyncMock).not.toHaveBeenCalled()
  })

  it('refuses a URL that is not a pull request, and still checks the parts it took', async () => {
    for (const url of ['https://github.com/acme/widgets/issues/9', 'https://github.com/acme/widgets/pull/12a']) {
      const r = await runSlice(url)
      expect(r.code, url).toBe(1)
    }
    const slug = await runSlice('https://github.com/acme/-x/pull/3')
    expect(slug.code).toBe(1)
    expect(slug.stderr).toContain('not a plain owner/name repository slug')
  })

  it('answers a very long hostile URL without a regex stall', async () => {
    const r = await runSlice('https://github.com/' + 'a/'.repeat(100000) + 'pull/1x')
    expect(r.code).toBe(1)
  })
})
