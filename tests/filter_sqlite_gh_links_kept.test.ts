// The sqlite3 filter keeps the error a script prints with its line number, and `gh api` keeps the links that lead outside the API (w397 cases 1 and 2). Every case goes through `apply` as the shipped path does. PROVENANCE FORMAT-DERIVED: the error prefix `%s near line %d:` with the types `Parse error`, `Runtime error` and `Error` follows sqlite/sqlite src/shell.c.in at tag version-3.46.1, line 11716 (https://raw.githubusercontent.com/sqlite/sqlite/version-3.46.1/src/shell.c.in), and it is used when the input is a file, `.read` or a pipe; no run could be captured on this machine. PROVENANCE FORMAT-DERIVED: the field names and the shape of the release asset, check run, commit status and artifact objects follow the public GitHub REST schema (https://github.com/github/rest-api-description, descriptions/api.github.com/api.github.com.json: schemas release-asset, check-run, status, artifact, content-file, release); the values are invented placeholders.

import { describe, expect, it } from 'vitest'
import { filterByName } from '../src/tool_filters/index.js'

function run(name: string, stdout: string, argv: string[], exitCode = 0, stderr = ''): string {
  const filter = filterByName(name)
  expect(filter).not.toBeNull()
  return filter?.apply(stdout, stderr, exitCode, argv).text as string
}

describe('sqlite3 keeps an error that names its line', () => {
  const rows = (n: number): string[] => Array.from({ length: n }, (_, i) => `${i + 1}|user${i + 1}|2026-01-${String((i % 28) + 1).padStart(2, '0')}`)

  it.each([
    'Parse error near line 12: no such table: users',
    'Runtime error near line 40: UNIQUE constraint failed: users.id (19)',
    'Error near line 7: near "SELEC": syntax error',
    'Error: unable to open database "app.db": unable to open database file',
  ])('keeps %s among 30 rows', (err) => {
    const merged = [...rows(14), err, ...rows(16)].join('\n')
    const out = run('sqlite3', merged, ['sqlite3', 'app.db', '.read migrate.sql'])
    expect(out).toContain(err)
  })

  it('still counts a data row that merely begins with the word Error as data', () => {
    const merged = [...rows(14), '15|Error near line 3 of the form|x', ...rows(16)].join('\n')
    const out = run('sqlite3', merged, ['sqlite3', 'app.db', 'select * from t'])
    expect(out).not.toContain('Error near line 3 of the form')
  })

  it('keeps each of several errors, in order', () => {
    const errs = ['Parse error near line 3: no such table: a', 'Runtime error near line 9: no such column: b']
    const out = run('sqlite3', [...rows(10), errs[0]!, ...rows(10), errs[1]!, ...rows(10)].join('\n'), ['sqlite3', 'app.db', '.read m.sql'])
    expect(out.indexOf(errs[0]!)).toBeGreaterThanOrEqual(0)
    expect(out.indexOf(errs[1]!)).toBeGreaterThan(out.indexOf(errs[0]!))
  })
})

describe('gh api keeps the links that lead outside the API', () => {
  const api = (path: string): string => `https://api.github.com/repos/octocat/Hello-World/${path}`
  const gh = (obj: unknown): string => run('gh', JSON.stringify(obj), ['gh', 'api', 'repos/octocat/Hello-World/releases/assets/1'])

  it('keeps the download address of a release asset and drops its API urls', () => {
    const out = gh({
      url: api('releases/assets/1'),
      id: 1,
      name: 'tool-linux.tar.gz',
      browser_download_url: 'https://github.com/octocat/Hello-World/releases/download/v1.0.0/tool-linux.tar.gz',
      uploader: { login: 'octocat', avatar_url: 'https://github.com/images/error/octocat_happy.gif', followers_url: api('followers'), gravatar_id: '' },
    })
    expect(out).toContain('"browser_download_url": "https://github.com/octocat/Hello-World/releases/download/v1.0.0/tool-linux.tar.gz"')
    expect(out).toContain('avatar_url')
    expect(out).not.toContain('followers_url')
    expect(out).toMatch(/stripped 2 \*_url boilerplate fields/)
  })

  it('keeps the address of a failed outside check on a status and a check run', () => {
    const out = gh({
      statuses: [{ state: 'failure', context: 'ci/build', target_url: 'https://ci.example.com/build/42', url: api('statuses/1'), creator: { followers_url: api('followers') } }],
      check_runs: [{ name: 'lint', conclusion: 'failure', details_url: 'https://checks.example.com/run/9', html_url: 'https://github.com/octocat/Hello-World/runs/9', check_suite_url: api('check-suites/3') }],
    })
    expect(out).toContain('https://ci.example.com/build/42')
    expect(out).toContain('https://checks.example.com/run/9')
    expect(out).not.toContain('check_suite_url')
    expect(out).not.toContain('followers_url')
  })

  it('keeps the archive address of an artifact', () => {
    const out = gh({ artifacts: [{ id: 5, name: 'dist', archive_download_url: api('actions/artifacts/5/zip'), url: api('actions/artifacts/5'), workflow_run: { id: 2 } }], total_count: 1, labels_url: api('labels{/name}') })
    expect(out).toContain('archive_download_url')
    expect(out).not.toContain('labels_url')
  })

  it.each(['upload_url', 'download_url', 'raw_url', 'log_url', 'environment_url', 'external_url'])('keeps %s, which names a host or file the id does not give', (key) => {
    const out = gh({ [key]: `https://example.com/${key}`, issues_url: api('issues{/number}'), keep: 1 })
    expect(out).toContain(`https://example.com/${key}`)
    expect(out).not.toContain('issues_url')
  })

  it.each(['issues_url', 'followers_url', 'tarball_url', 'zipball_url', 'diff_url', 'patch_url', 'logs_url', 'blob_url'])('still drops %s, which the repository path and the id give', (key) => {
    const out = gh({ [key]: api(key), name: 'x' })
    expect(out).not.toContain(key)
  })
})
