/** Tests for the CI/security-scanner filter family (Batch H). Covers: GhRunLogFilter, GhFilter (including *_url stripping), ActFilter, GenericCIFilter, PreCommitFilter, BanditFilter, TrivyFilter, SnykFilter, SemgrepFilter. Ported from: tests/test_bash_compress_ci.py tests/test_bash_compress_security.py tests/test_bash_compress_gh_enhanced.py tests/test_bash_compress_pre_commit_enhanced.py */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  GhRunLogFilter,
  GhFilter,
  ActFilter,
  GenericCIFilter,
  PreCommitFilter,
  BanditFilter,
  TrivyFilter,
  SnykFilter,
  SemgrepFilter,
  CI_FILTERS,
} from '../src/tool_filters/ci.js'
import { TOOL_FILTERS, compressOutput, detectFromCommand, selectFilter } from '../src/tool_filters/dispatch.js'

// --------------------------------------------------------------------------- Helpers ---------------------------------------------------------------------------

function apply(
  filter: { compress: (a: string, b: string, c: number, d: string[]) => string },
  stdout: string,
  argv: string[],
  { stderr = '', exitCode = 0 } = {},
): string {
  return filter.compress(stdout, stderr, exitCode, argv)
}

// --------------------------------------------------------------------------- GhRunLogFilter — dispatch ---------------------------------------------------------------------------

describe('GhRunLogFilter dispatch', () => {
  const f = new GhRunLogFilter()

  it('matches gh run view with --log', () => {
    expect(f.matches(['gh', 'run', 'view', '123456789', '--log'])).toBe(true)
  })

  it('matches with --exit-status after --log', () => {
    expect(f.matches(['gh', 'run', 'view', '123456789', '--log', '--exit-status'])).toBe(true)
  })

  it('does not match gh run view without --log', () => {
    expect(f.matches(['gh', 'run', 'view', '123456789'])).toBe(false)
  })

  it('does not match gh pr view', () => {
    expect(f.matches(['gh', 'pr', 'view', '42'])).toBe(false)
  })

  // `--log-failed` is the spelling CI triage actually reaches for. `argv.includes('--log')` is a whole-token test, so it never matched, and the command fell through to GhFilter -- which strips no job/step column prefix, leaving its ^-anchored step regexes matching nothing. The bug was invisible because every existing case spelled the flag `--log`.
  it('matches gh run view with --log-failed', () => {
    expect(f.matches(['gh', 'run', 'view', '123456789', '--log-failed'])).toBe(true)
  })

  it('selectFilter routes --log-failed to GhRunLogFilter, not GhFilter', () => {
    expect(selectFilter(['gh', 'run', 'view', '123456789', '--log-failed'])).toBeInstanceOf(
      GhRunLogFilter,
    )
  })

  it('does not match an unrelated flag that merely starts with --log', () => {
    expect(f.matches(['gh', 'run', 'view', '123456789', '--logo'])).toBe(false)
  })

  it('selectFilter returns GhRunLogFilter for gh run view --log', () => {
    expect(selectFilter(['gh', 'run', 'view', '123456789', '--log'])).toBeInstanceOf(
      GhRunLogFilter,
    )
  })

  it('plain gh run view still uses GhFilter', () => {
    expect(selectFilter(['gh', 'run', 'view', '123456789'])).toBeInstanceOf(GhFilter)
  })
})

// --------------------------------------------------------------------------- GhRunLogFilter — timestamp stripping ---------------------------------------------------------------------------

// PROVENANCE FORMAT-DERIVED: `gh run view --log` prints `<job name>\t<step name>\t<timestamp> <text>` per line (gh's `run view` source, pkg/cmd/run/view, `log` output); gh is not run against a matrix here, so the job names and lines are made up. Not a capture.
describe('GhRunLogFilter matrix jobs', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('keeps one line per job so a matrix log says which job a line came from', () => {
    const row = (job: string, step: string, text: string): string => `${job}\t${step}\t2024-01-15T12:34:56.1234567Z ${text}`
    const out = f.compress(
      [
        row('test (ubuntu-latest, 20)', 'Run tests', 'FAIL src/a.test.ts'),
        row('test (ubuntu-latest, 20)', 'Run tests', 'Tests: 1 failed'),
        row('test (windows-latest, 22)', 'Run tests', 'all good here'),
        row('lint', 'Run lint', 'no problems'),
      ].join('\n') + '\n',
      '',
      1,
      argv,
    )
    for (const job of ['test (ubuntu-latest, 20)', 'test (windows-latest, 22)', 'lint']) {
      expect(out.split('\n').filter((l) => l.includes(job)), job).toHaveLength(1)
    }
    expect(out).toContain('FAIL src/a.test.ts')
    expect(out.indexOf('test (ubuntu-latest, 20)')).toBeLessThan(out.indexOf('FAIL src/a.test.ts'))
  })
})

describe('GhRunLogFilter timestamp stripping', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('strips ISO-8601 timestamp prefix', () => {
    const out = f.compress(
      '2024-01-15T12:34:56.1234567Z Set up job\n2024-01-15T12:34:57.0000000Z Run actions/checkout@v4\n',
      '',
      0,
      argv,
    )
    expect(out).not.toContain('2024-01-15T')
    expect(out).toContain('Set up job')
  })

  it('preserves line content after timestamp', () => {
    const out = f.compress('2024-06-01T00:00:00.0000000Z hello world\n', '', 0, argv)
    expect(out).toContain('hello world')
  })
})

// --------------------------------------------------------------------------- GhRunLogFilter — setup action collapsing ---------------------------------------------------------------------------

describe('GhRunLogFilter setup action collapsing', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('collapses setup action lines into a summary', () => {
    const lines = [
      'Run actions/checkout@v4',
      'Run actions/setup-node@v3',
      'Run actions/cache@v3',
    ].join('\n')
    const out = f.compress(lines, '', 0, argv)
    expect(out).not.toContain('Run actions/checkout@v4')
    expect(out).toContain('3 actions collapsed')
  })
})

// --------------------------------------------------------------------------- GhRunLogFilter — boilerplate dropping ---------------------------------------------------------------------------

describe('GhRunLogFilter boilerplate dropping', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('drops boilerplate lines', () => {
    const out = f.compress(
      'Setting up runner\nRunner version 2.313.0\nOperating System     : Ubuntu 22.04\nActual step output here\n',
      '',
      0,
      argv,
    )
    expect(out).not.toContain('Setting up runner')
    expect(out).not.toContain('Runner version')
    expect(out).toContain('Actual step output here')
  })
})

// --------------------------------------------------------------------------- GhRunLogFilter — cleanup dropping ---------------------------------------------------------------------------

describe('GhRunLogFilter cleanup dropping', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('drops cleanup lines', () => {
    const out = f.compress(
      'Some useful log line\nPost job cleanup.\nCleaning up orphan processes\nPost Run actions/checkout@v4\n',
      '',
      0,
      argv,
    )
    expect(out).not.toContain('Post job cleanup')
    expect(out).not.toContain('Cleaning up orphan processes')
    expect(out).not.toContain('Post Run')
    expect(out).toContain('Some useful log line')
  })
})

// --------------------------------------------------------------------------- GhRunLogFilter — group collapsing ---------------------------------------------------------------------------

describe('GhRunLogFilter group collapsing', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('collapses a large passing group', () => {
    const groupBody = Array.from({ length: 30 }, (_, i) => `  line ${i}`).join('\n')
    const out = f.compress(`##[group]Set up Python\n${groupBody}\n##[endgroup]\n`, '', 0, argv)
    expect(out).toContain('Set up Python')
    expect(out).toContain('30 lines collapsed')
    expect(out).not.toContain('line 0')
  })

  it('preserves group that contains a failure', () => {
    const bodyLines = [
      ...Array.from({ length: 25 }, (_, i) => `  line ${i}`),
      '  Error: build failed',
    ].join('\n')
    const out = f.compress(`##[group]Build\n${bodyLines}\n##[endgroup]\n`, '', 0, argv)
    expect(out).toContain('Error: build failed')
  })

  it('preserves small groups verbatim', () => {
    const groupBody = Array.from({ length: 5 }, (_, i) => `  step ${i}`).join('\n')
    const out = f.compress(`##[group]Quick step\n${groupBody}\n##[endgroup]\n`, '', 0, argv)
    expect(out).toContain('step 0')
    expect(out).toContain('step 4')
  })

  it('keeps the step name of every kept group, so a failure stays attributable', () => {
    // The per-line job/step TAB columns are stripped, so ##[group] is the only step attribution left. A kept group that loses its header makes its failure lines untraceable, while a collapsed group keeps its name -- exactly inverted.
    const input = [
      '##[group]Run npm run build',
      'build line 0',
      'build line 1',
      '##[endgroup]',
      '##[group]Run npm test',
      'tests running',
      'Error: expected 3 to be 4',
      '##[endgroup]',
      '##[group]Run npm run lint',
      ...Array.from({ length: 25 }, (_, i) => `lint line ${i}`),
      '##[endgroup]',
      'Done.',
      '',
    ].join('\n')
    const out = f.compress(input, '', 0, argv)
    const body = out.split('\n').filter((ln) => !ln.startsWith('[token-goat:') && ln !== '')
    expect(body).toEqual([
      '[group: Run npm run build]',
      'build line 0',
      'build line 1',
      '[group: Run npm test]',
      'tests running',
      'Error: expected 3 to be 4',
      '[group: Run npm run lint — 25 lines collapsed by token-goat]',
      'Done.',
    ])
    // Control: the large passing group is still collapsed, so the fix does not work by giving up on compression.
    expect(out).not.toContain('lint line 0')
    expect(out).not.toContain('lint line 24')
  })
})

// --------------------------------------------------------------------------- GhRunLogFilter — failure lines kept ---------------------------------------------------------------------------

describe('GhRunLogFilter failure lines', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('keeps failure lines verbatim', () => {
    const out = f.compress(
      '2024-01-01T00:00:00.0000000Z ##[error]Process completed with exit code 1\n' +
        '2024-01-01T00:00:01.0000000Z FAILED: tests/test_foo.py\n',
      '',
      0,
      argv,
    )
    expect(out).toContain('Process completed with exit code 1')
    expect(out).toContain('FAILED: tests/test_foo.py')
  })
})

// --------------------------------------------------------------------------- GhRunLogFilter — ##[command] echo dropping ---------------------------------------------------------------------------

describe('GhRunLogFilter command echo dropping', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('drops ##[command] echo lines', () => {
    const out = f.compress(
      '##[command]echo Hello\n##[command]/bin/bash -e /runner/_temp/step.sh\nActual step output here\n',
      '',
      0,
      argv,
    )
    expect(out).not.toContain('echo Hello')
    expect(out).not.toContain('/runner/_temp/step.sh')
    expect(out).toContain('Actual step output here')
    expect(out).toContain('##[command] echo lines')
  })

  it('keeps a ##[command] line that contains an error signal', () => {
    const out = f.compress(
      "##[command]echo 'Error: something went wrong'\nNormal output\n",
      '',
      0,
      argv,
    )
    expect(out).toContain('Error: something went wrong')
  })
})

// --------------------------------------------------------------------------- GhRunLogFilter — step-name TAB prefix stripping ---------------------------------------------------------------------------

describe('GhRunLogFilter step-name TAB prefix stripping', () => {
  const f = new GhRunLogFilter()
  const argv = ['gh', 'run', 'view', '1', '--log']

  it('strips the job-name TAB step-name TAB prefix and timestamp from each line, keeping the job name once per job (realistic two-tab-field format)', () => {
    const out = f.compress(
      'build (ubuntu-latest)\tRun tests\t2024-01-15T12:34:56.1234567Z Hello from step\n' +
        'test (ubuntu-latest)\tRun tests\t2024-01-15T12:34:57.0000000Z Test line\n',
      '',
      0,
      argv,
    )
    expect(out.split('\n').filter((l) => l.includes('ubuntu-latest'))).toEqual(['[job: build (ubuntu-latest)]', '[job: test (ubuntu-latest)]'])
    expect(out).not.toContain('2024-01-15T')
    expect(out).not.toContain('Run tests')
    expect(out).toContain('Hello from step')
    expect(out).toContain('Test line')
  })

  it('does not sweep genuine content into the setup-action bucket when the step name itself matches (regression: only the job-name field was stripped, leaving the step-name field to collide with _GH_LOG_SETUP_ACTION_RE)', () => {
    // Real gh CLI job step names for a `uses: actions/checkout@v3` step are literally "Run actions/checkout@v3" — if only the job-name field gets stripped, that step name becomes the leftover line prefix and falsely matches the "Run <owner>/<repo>@<ref>" setup-action pattern, sweeping the step's genuine log content away with it.
    const out = f.compress(
      'build (ubuntu-latest)\tRun actions/checkout@v3\t2024-01-15T12:34:56.1234567Z Syncing repository: myorg/myrepo\n' +
        'build (ubuntu-latest)\tRun actions/checkout@v3\t2024-01-15T12:34:57.0000000Z Checking out ref refs/heads/main\n',
      '',
      0,
      argv,
    )
    expect(out).toContain('Syncing repository: myorg/myrepo')
    expect(out).toContain('Checking out ref refs/heads/main')
    expect(out).not.toMatch(/actions? collapsed/)
  })
})

// --------------------------------------------------------------------------- GhFilter — gh api *_url stripping ---------------------------------------------------------------------------

describe('GhFilter gh api *_url stripping', () => {
  const f = new GhFilter()

  it('passes through gh api with no *_url fields unchanged', () => {
    const content = '{"id": 1, "name": "test"}'
    const out = apply(f, content, ['gh', 'api', '/user'])
    expect(out).toContain('"id": 1')
    expect(out).toContain('"name": "test"')
    expect(out).not.toContain('[token-goat]')
  })

  it('strips boilerplate *_url fields and emits a count note', () => {
    const payload = JSON.stringify({
      login: 'octocat',
      id: 1,
      followers_url: 'https://api.github.com/users/octocat/followers',
      html_url: 'https://github.com/octocat',
    })
    const out = apply(f, payload, ['gh', 'api', '/user'])
    expect(out).toContain('"login": "octocat"')
    expect(out).toContain('html_url')
    expect(out).not.toContain('followers_url')
    expect(out).toContain('stripped 1 *_url boilerplate fields')
  })

  it('keeps all preserved url fields', () => {
    const payload = JSON.stringify({
      html_url: 'h',
      avatar_url: 'a',
      clone_url: 'c',
      ssh_url: 's',
      followers_url: 'f',
    })
    const out = apply(f, payload, ['gh', 'api', '/user'])
    expect(out).toContain('html_url')
    expect(out).toContain('avatar_url')
    expect(out).toContain('clone_url')
    expect(out).toContain('ssh_url')
    expect(out).not.toContain('followers_url')
  })

  it('strips noise keys gravatar_id and site_admin', () => {
    const payload = JSON.stringify({
      login: 'octocat',
      gravatar_id: '',
      site_admin: false,
    })
    const out = apply(f, payload, ['gh', 'api', '/user'])
    expect(out).not.toContain('gravatar_id')
    expect(out).not.toContain('site_admin')
    expect(out).toContain('"login": "octocat"')
  })

  it('recursively strips *_url fields in nested objects', () => {
    const payload = JSON.stringify({
      repo: {
        name: 'myrepo',
        forks_url: 'https://api.github.com/repos/o/r/forks',
        html_url: 'https://github.com/o/r',
      },
    })
    const out = apply(f, payload, ['gh', 'api', '/repos/o/r'])
    expect(out).not.toContain('forks_url')
    expect(out).toContain('"name": "myrepo"')
    expect(out).toContain('html_url')
  })

  it('strips *_url fields in array items', () => {
    const payload = JSON.stringify([
      { login: 'a', followers_url: 'x' },
      { login: 'b', followers_url: 'y' },
    ])
    const out = apply(f, payload, ['gh', 'api', '/orgs/example/members'])
    expect(out).not.toContain('followers_url')
    expect(out).toContain('"login": "a"')
    expect(out).toContain('"login": "b"')
    expect(out).toContain('stripped 2 *_url boilerplate fields')
  })

  it('falls back gracefully on non-JSON output', () => {
    const out = apply(f, 'Not JSON at all', ['gh', 'api', '/repos/o/r'])
    expect(out).toContain('Not JSON at all')
    expect(out).not.toContain('[token-goat]')
  })
})

// --------------------------------------------------------------------------- GhFilter — gh run view pass/fail collapsing ---------------------------------------------------------------------------

describe('GhFilter gh run view pass/fail collapsing', () => {
  const f = new GhFilter()
  const argv = ['gh', 'run', 'view', '1234']

  // FORMAT-DERIVED: `gh run view <id>` prints the headline as `✓ <branch> <workflow> · <id>`, each job as `✓ <name> in <time> (ID <n>)` and its steps indented below the job (cli/cli pkg/cmd/run/view).
  it('keeps the headline and every passing job of a green run, folding only the indented steps', () => {
    const green = [
      '✓ main CI · 123456',
      'Triggered via push about 1 hour ago',
      '',
      'JOBS',
      '✓ build in 30s (ID 456)',
      '  ✓ Set up job',
      '  ✓ Run actions/checkout@v4',
      '✓ test in 20s (ID 789)',
      '  ✓ Set up job',
      '  ✓ Run tests',
      '',
      'For more information about a job, try: gh run view --job=<job-id>',
    ].join('\n')
    const out = apply(f, green, argv)
    expect(out).toContain('✓ main CI · 123456')
    expect(out).toContain('✓ build in 30s (ID 456)')
    expect(out).toContain('✓ test in 20s (ID 789)')
    expect(out).not.toContain('Run actions/checkout@v4')
    expect(out).not.toContain('  ✓ Set up job')
    expect(out).toContain('collapsed 4 passing step headers')
  })

  it('removes indented ✓ pass-step lines', () => {
    const out = apply(f, '✓ job in 3s (ID 1)\n  ✓ Set up job\nJob succeeded', argv)
    expect(out).not.toContain('Set up job')
    expect(out).toContain('✓ job in 3s (ID 1)')
  })

  it('removes ✓ pass-step lines', () => {
    const out = apply(f, '  ✓ Set up job\nJob succeeded', argv)
    expect(out).not.toContain('✓ Set up job')
  })

  it('emits collapsed-count note for three ✓ lines', () => {
    const out = apply(f, '  ✓ Step 1\n  ✓ Step 2\n  ✓ Step 3\nJob succeeded', argv)
    expect(out).toContain('collapsed 3 passing step headers')
  })

  it('drops indented children of pass-step', () => {
    const out = apply(f, '  ✓ Set up job\n    Run actions/checkout@v4\nJob succeeded', argv)
    expect(out).not.toContain('Run actions/checkout@v4')
  })

  it('keeps non-indented line after pass-step', () => {
    const out = apply(f, '  ✓ Set up job\nNon-indented content\nMore content', argv)
    expect(out).toContain('Non-indented content')
  })

  it('√ symbol also triggers pass-step collapse', () => {
    const out = apply(f, '  √ Build\nJob succeeded', argv)
    expect(out).not.toContain('√ Build')
    expect(out).toContain('collapsed 1 passing step headers')
  })

  it('keeps ✗ fail-step lines', () => {
    const out = apply(f, '✗ Run linters\nJob failed', argv)
    expect(out).toContain('✗ Run linters')
  })

  it('keeps indented children of fail-step', () => {
    const out = apply(f, '✗ Run linters\n  Process completed with exit code 1.\n  ##[error]linter failed', argv)
    expect(out).toContain('Process completed with exit code 1.')
    expect(out).toContain('##[error]linter failed')
  })

  it('FAILED: prefix triggers fail path', () => {
    const out = apply(f, 'FAILED: something went wrong', argv)
    expect(out).toContain('FAILED: something went wrong')
  })

  it('Error: prefix triggers fail path', () => {
    const out = apply(f, 'Error: something went wrong', argv)
    expect(out).toContain('Error: something went wrong')
  })
})

// --------------------------------------------------------------------------- GhFilter — gh list truncation ---------------------------------------------------------------------------

describe('GhFilter gh list truncation', () => {
  const f = new GhFilter()

  // Real `gh pr/run/issue list` output (verified against gh 2.81.0, non-TTY/piped -- exactly how the bash hook captures it) has NO header row: every non-empty line is a data row.
  function makeListOutput(nRows: number): string {
    const rows = Array.from({ length: nRows }, (_, i) => `${i + 1}\tPR title #${i + 1}\tfeature/branch-${i + 1}`)
    return rows.join('\n')
  }

  it('passes through 30 data rows without truncation', () => {
    const out = apply(f, makeListOutput(30), ['gh', 'pr', 'list'])
    expect(out).not.toContain('showing first')
  })

  it('truncates 31 data rows with count note', () => {
    const out = apply(f, makeListOutput(31), ['gh', 'pr', 'list'])
    expect(out).toContain('showing first 30 of 31 prs')
  })

  it('first row (a real data row, not a fabricated header) is preserved after truncation', () => {
    const out = apply(f, makeListOutput(31), ['gh', 'pr', 'list'])
    expect(out).toContain('PR title #1')
  })

  it('31st row is absent after truncation', () => {
    const out = apply(f, makeListOutput(31), ['gh', 'pr', 'list'])
    expect(out).not.toContain('PR title #31')
  })

  it('note pluralises subcommand name correctly for run', () => {
    const out = apply(f, makeListOutput(31), ['gh', 'run', 'list'])
    expect(out).toContain('31 runs')
  })

  it('regression: real headerless gh output does not misclassify the first data row as a header, undercounting the total by 1', () => {
    // Before the fix, compressGhList treated line 0 as a "header" and skipped it when scanning for data rows, so a 32-row real (headerless) gh list output was miscounted as 31 data rows and the summary undercounted the true total by one.
    const out = apply(f, makeListOutput(32), ['gh', 'pr', 'list'])
    expect(out).toContain('showing first 30 of 32 prs')
  })

  it('regression: global -R/--repo value flag before the subcommand does not shift positional routing', () => {
    // Real gh syntax: `gh -R owner/repo pr list` and `gh --repo owner/repo pr list` are valid, commonly-used invocations (global repo override placed before the subcommand). Before the fix, positionalArgs() had no knowledge that -R/--repo consumes a separate next-token value, so that value token ("owner/repo") survived the filter and shifted positionals[0]/[1] from "pr"/"list" to "owner/repo"/"pr" -- silently missing the dedicated list-truncation path.
    const out = apply(f, makeListOutput(31), ['gh', '-R', 'owner/repo', 'pr', 'list'])
    expect(out).toContain('showing first 30 of 31 prs')
  })

  it('regression: --repo=owner/repo (equals form) still routes correctly (sanity check)', () => {
    const out = apply(f, makeListOutput(31), ['gh', '--repo=owner/repo', 'pr', 'list'])
    expect(out).toContain('showing first 30 of 31 prs')
  })
})

// --------------------------------------------------------------------------- GhFilter — pr view passthrough ---------------------------------------------------------------------------

describe('GhFilter gh pr view passthrough', () => {
  it('passes through pr view without emitting a note', () => {
    const f = new GhFilter()
    const out = apply(f, 'Title: foo\nBody: bar', ['gh', 'pr'])
    expect(out).toContain('Title: foo')
    expect(out).toContain('Body: bar')
    expect(out).not.toContain('[token-goat:')
  })

  it('strips gh event listen tip boilerplate from stderr while keeping real errors and stdout', () => {
    const f = new GhFilter()
    const stderr = [
      'Tip: Use gh event listen to wait for updates instead of polling:',
      '  gh event listen --resource https://github.com/o/r/pull/1 --event com.github.pull_request.review.submitted.v1',
      '',
      'Warning: network retry succeeded',
    ].join('\n')
    const stdout = 'Title: PR mentioning gh event listen\nBody: Tip: keep stdout intact'
    const out = apply(f, stdout, ['gh', 'pr', 'view', '1'], { stderr })
    expect(out).toContain('Title: PR mentioning gh event listen')
    expect(out).toContain('Body: Tip: keep stdout intact')
    expect(out).toContain('Warning: network retry succeeded')
    expect(out).not.toContain('Tip: Use gh event listen')
    expect(out).not.toContain('--event com.github.pull_request.review.submitted.v1')
  })

  it('strips standalone gh event listen command hints from stderr', () => {
    const f = new GhFilter()
    const stderr = '$ gh event listen --resource https://github.com/o/r/pull/1\n'
    const out = apply(f, '{"title":"ok"}', ['gh', 'pr', 'view', '1', '--json', 'title'], { stderr })
    expect(out).toBe('{"title":"ok"}')
  })

  // Provenance HAND-DERIVED: tip wording follows the existing rows; gh's own hint (cli/cli pkg/cmd/event/shared/hint.go) indents the command and its flags.
  it('keeps an error line that follows a gh event listen tip', () => {
    const f = new GhFilter()
    const stderr = [
      'Tip: Use gh event listen to wait for updates instead of polling:',
      '  gh event listen --resource https://github.com/o/r/pull/1 --event com.github.pull_request.review.submitted.v1',
      '  error: token expired',
    ].join('\n')
    const out = apply(f, '{"title":"ok"}', ['gh', 'pr', 'view', '1'], { stderr })
    expect(out).toContain('error: token expired')
    expect(out).not.toContain('Tip: Use gh event listen')
    expect(out).not.toContain('--resource')
  })

  it('drops the flag lines and backslash continuations of a gh event listen tip only', () => {
    const f = new GhFilter()
    const stderr = [
      'Tip: Use gh event listen to wait for updates instead of polling:',
      '  gh event listen --resource https://github.com/o/r/pull/1 \\',
      '    the-continued-argument',
      '    --event com.github.pull_request.review.submitted.v1',
      '    --timeout 30m',
      '  error: token expired',
    ].join('\n')
    const out = apply(f, '{"title":"ok"}', ['gh', 'pr', 'view', '1'], { stderr })
    expect(out).not.toContain('the-continued-argument')
    expect(out).not.toContain('--timeout 30m')
    expect(out).toContain('error: token expired')
  })

  // FORMAT-DERIVED: https://github.com/cli/cli/blob/trunk/pkg/cmd/event/shared/hint.go (printListenHint and its two listenHint values, PrintListenHint and PrintChecksListenHint), read this run; backticks are the Docf %[1]s argument.
  const ghHintBlock = (purpose: string, events: string, readNote: string, snapshot: string): string[] => [
    `hint: ${purpose}, use this instead of polling:`,
    `    gh event listen --resource https://github.com/o/r/pull/1 --event ${events}`,
    '  - It prints the first event as a JSON line on stdout and exits; run it again to wait for the next one.',
    '  - Add `--timeout` to stop waiting after a while, for example `--timeout 30m`; it then exits with status 8.',
    `  - ${readNote}`,
    `  - It misses changes made before it starts, so read ${snapshot} once it is running.`,
    '  - See `gh event listen --help` for other event types.',
  ]
  const ghPrHint = ghHintBlock(
    'if you need to wait for this pull request to be reviewed, merged, or closed before continuing',
    'com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1',
    'Events carry no details; read the pull request to see what changed.',
    'the pull request',
  )
  const ghChecksHint = ghHintBlock(
    'if you need to wait for the checks of this pull request to finish before continuing',
    'com.github.pull_request.check_suite.status.changed.v1',
    'Each check suite, such as a workflow run, sends its own event with its conclusion when it completes; after each event, read the checks with `gh pr checks https://github.com/o/r/pull/1`, and if any are still pending, run the listener again.',
    'the checks',
  )

  it.each([
    ['pull request', ghPrHint],
    ['checks', ghChecksHint],
  ])('drops the whole gh event listen hint block printed for the %s', (_name, block) => {
    const f = new GhFilter()
    const stderr = ['error: before', ...block, 'error: after'].join('\n')
    const out = apply(f, '{"title":"ok"}', ['gh', 'pr', 'view', '1'], { stderr })
    expect(out).toContain('error: before')
    expect(out).toContain('error: after')
    expect(out).not.toContain('hint:')
    expect(out).not.toContain('gh event listen')
    expect(out).not.toContain('It prints the first event')
    expect(out).not.toContain('--timeout')
    expect(out).not.toContain('It misses changes')
    expect(out).not.toContain('Events carry no details')
    expect(out).not.toContain('Each check suite')
    expect(out).toContain('{"title":"ok"}')
  })

  it('keeps an indented error line and a later bullet that follow a gh event listen hint block', () => {
    const f = new GhFilter()
    const stderr = [...ghPrHint, '  error: token expired', '  - not part of the hint'].join('\n')
    const out = apply(f, '{"title":"ok"}', ['gh', 'pr', 'view', '1'], { stderr })
    expect(out).toContain('error: token expired')
    expect(out).toContain('- not part of the hint')
    expect(out).not.toContain('hint: if you need')
    expect(out).not.toContain('It misses changes')
  })

  it('keeps a hint line that is not followed by the gh event listen command', () => {
    const f = new GhFilter()
    const stderr = ['hint: use this instead of polling:', '  - It prints the first event as a JSON line', 'error: real'].join('\n')
    const out = apply(f, '{"title":"ok"}', ['gh', 'pr', 'view', '1'], { stderr })
    expect(out).toContain('hint: use this instead of polling:')
    expect(out).toContain('It prints the first event as a JSON line')
    expect(out).toContain('error: real')
  })

  it('returns stderr text unchanged when no gh event listen tip is in it', () => {
    const f = new GhFilter()
    const stderr = '\n  indented warning\n\nerror: nope\n'
    const out = apply(f, '', ['gh', 'pr', 'view', '1'], { stderr })
    expect(out).toContain('\n  indented warning\n\nerror: nope')
  })
})

// --------------------------------------------------------------------------- ActFilter — dispatch ---------------------------------------------------------------------------

describe('ActFilter dispatch', () => {
  const f = new ActFilter()

  it('matches act', () => {
    expect(f.matches(['act'])).toBe(true)
    expect(f.matches(['act', '-j', 'test'])).toBe(true)
    expect(f.matches(['act', 'push'])).toBe(true)
  })

  it('does not match other commands', () => {
    expect(f.matches(['gh', 'run', 'view'])).toBe(false)
    expect(f.matches(['docker'])).toBe(false)
  })

  it('selectFilter returns ActFilter', () => {
    expect(selectFilter(['act', '-j', 'build'])).toBeInstanceOf(ActFilter)
  })
})

// --------------------------------------------------------------------------- ActFilter — prefix stripping ---------------------------------------------------------------------------

describe('ActFilter prefix stripping', () => {
  const f = new ActFilter()

  it('strips [job/step] | prefix from body lines', () => {
    const out = apply(f, '[build/install-deps] | npm install\n[build/install-deps] | added 100 packages\n', ['act', '-j', 'build'])
    expect(out).not.toContain('[build/install-deps]')
    expect(out).toContain('npm install')
    expect(out).toContain('added 100 packages')
  })
})

// --------------------------------------------------------------------------- ActFilter — status lines preserved ---------------------------------------------------------------------------

describe('ActFilter status lines', () => {
  const f = new ActFilter()

  it('keeps success status line ✅', () => {
    const out = apply(f, '[build/run-tests] ✅\n', ['act'])
    expect(out).toContain('✅')
  })

  it('keeps failure status line ❌', () => {
    const out = apply(f, '[build/run-tests] ❌\n', ['act'])
    expect(out).toContain('❌')
  })
})

// --------------------------------------------------------------------------- ActFilter — docker pull collapsing ---------------------------------------------------------------------------

describe('ActFilter docker pull collapsing', () => {
  const f = new ActFilter()

  it('collapses docker pull progress lines', () => {
    const lines = [
      '[build/setup] | Pulling from library/node',
      '[build/setup] | Waiting',
      '[build/setup] | Verifying Checksum',
      '[build/setup] | Pull complete',
      '[build/setup] | Digest: sha256:abc123',
      '[build/setup] | Status: Downloaded newer image',
    ].join('\n')
    const out = apply(f, lines, ['act'])
    expect(out).toContain('docker-pull progress lines')
    expect(out).not.toContain('Pull complete')
  })
})

// --------------------------------------------------------------------------- ActFilter — matrix expansion collapsing ---------------------------------------------------------------------------

describe('ActFilter matrix expansion collapsing', () => {
  const f = new ActFilter()

  it('collapses matrix expansion lines', () => {
    const lines = [
      '[build/test] Matrix: {"os":"ubuntu-latest","node":"16"}',
      '[build/test] Matrix: {"os":"ubuntu-latest","node":"18"}',
      '[build/test] Matrix: {"os":"ubuntu-latest","node":"20"}',
    ].join('\n')
    const out = apply(f, lines, ['act'])
    expect(out).toContain('matrix expansion lines')
  })
})

// --------------------------------------------------------------------------- ActFilter — body lines stripped of prefix ---------------------------------------------------------------------------

describe('ActFilter body lines stripped of prefix', () => {
  const f = new ActFilter()

  it('combined: docker collapsed, status kept, failure kept, prefix stripped', () => {
    const lines = [
      '[build/setup] | Pulling from library/python',
      '[build/setup] | Pull complete',
      '[build/setup] | Digest: sha256:abc',
      '[build/run] | Running tests...',
      '[build/run] | test_foo ... ok',
      '[build/run] | FAILED: test_bar',
      '[build/run] ❌',
    ].join('\n')
    const out = apply(f, lines, ['act'])
    expect(out).toContain('docker-pull')
    expect(out).toContain('❌')
    expect(out).toContain('FAILED: test_bar')
    expect(out).toContain('Running tests...')
    // body lines should not carry the [build/...] prefix
    const bodyLinesWithPrefix = out
      .split('\n')
      .filter((ln) => ln.includes('[build/') && !ln.includes('❌') && !ln.includes('✅'))
    expect(bodyLinesWithPrefix).toEqual([])
  })
})

// --------------------------------------------------------------------------- GenericCIFilter — dispatch ---------------------------------------------------------------------------

describe('GenericCIFilter dispatch', () => {
  const f = new GenericCIFilter()

  it('matches on --log flag', () => {
    expect(f.matches(['some-ci-tool', '--log'])).toBe(true)
  })

  it('matches on logs subcommand', () => {
    expect(f.matches(['pipeline-cli', 'logs', '--job', 'build'])).toBe(true)
  })

  it('matches on pipeline keyword', () => {
    expect(f.matches(['ci-tool', 'pipeline', 'status'])).toBe(true)
  })

  it('matches on workflow keyword', () => {
    expect(f.matches(['tool', 'workflow', 'run'])).toBe(true)
  })

  it('does not match plain commands', () => {
    expect(f.matches(['pytest', '-v'])).toBe(false)
    expect(f.matches(['npm', 'install'])).toBe(false)
  })

  it('does not preempt GhRunLogFilter for gh run view --log', () => {
    expect(selectFilter(['gh', 'run', 'view', '123', '--log'])).toBeInstanceOf(GhRunLogFilter)
  })

  it('is registered last in the whole registry, not only last in its own family', () => {
    // Its matcher is keyword-only rather than binary-gated, so it is a catch-all for every family and not just for Batch H. Spread in Batch H's position it preempted SHELL_FILE_FILTERS, LANGUAGE_FILTERS and MISC_FILTERS for any command that merely mentioned one of its keywords. "Last" means last among the entries that can claim a command: TailTruncFilter sits behind it and always answers false from matches(), so it can never intercept anything.
    const claimable = TOOL_FILTERS.filter((x) => x.matches(['some-ci-tool', 'run', '--log-level', 'debug']))
    expect(claimable[claimable.length - 1]).toBeInstanceOf(GenericCIFilter)
    const ciIndex = TOOL_FILTERS.findIndex((x) => x instanceof GenericCIFilter)
    expect(ciIndex).toBeGreaterThan(-1)
    const probes = [['rg', '-n', 'x', 'src'], ['grep', '-rn', 'x', 'src'], ['ls', '-la'], ['wc', '-l', 'a.txt'], ['psql', '-c', 'select 1'], ['node', 'a.js']]
    for (const later of TOOL_FILTERS.slice(ciIndex + 1)) {
      for (const argv of probes) {
        expect(later.matches(argv), `${later.name} is registered behind the keyword catch-all, so it can never be reached for \`${argv.join(' ')}\``).toBe(false)
      }
    }
    expect(TOOL_FILTERS.filter((x) => x instanceof GenericCIFilter)).toHaveLength(1)
  })

  it('does not take a code search off the filter named for the search binary', () => {
    expect(selectFilter(['rg', '-n', '-C', '8', 'pipeline\\(|from_pretrained', 'src'])?.name).toBe('rg')
    expect(selectFilter(['grep', '-n', 'workflow\\|PERSIST_PATHS', 'notes.md'])?.name).toBe('grep')
    expect(selectFilter(['ls', '-la', 'logs'])?.name).toBe('ls')
    // Still the fallback for a CI command no binary-gated filter claims, which is the whole point of keeping it registered.
    expect(selectFilter(['some-ci-tool', 'run', '--log-level', 'debug'])).toBeInstanceOf(GenericCIFilter)
  })

  it('leaves a ripgrep context search with the recovery pointer its own filter writes', () => {
    // Fixture provenance: CAPTURE -- stdout of `rg -n -C 3 "loadConfig|enqueue|pipeline" src/worker.ts` run against this repository with ripgrep 15.1.0 (rev af60c2de9d), saved verbatim.
    const raw = readFileSync(join(__dirname, 'fixtures', 'tool_output', 'rg-15.1.0-context-worker.txt'), 'utf8')
    const argv = ['rg', '-n', '-C', '3', 'loadConfig|enqueue|pipeline', 'src/worker.ts']
    // Exactly what maybeCompressRewrite resolves, through the same entry point it uses, so the line budget is the shipped `balanced` profile rather than the looser default of a bare apply() call.
    const chosen = selectFilter(argv)
    expect(chosen?.name).toBe('rg')
    const viaChosen = compressOutput(chosen!, raw, '', 0, argv)
    const viaCi = compressOutput(f, raw, '', 0, argv)
    // What the CI filter cannot produce is the line that says what it removed and how to get it back, because it does not know it is looking at a search. Pinned by name so a future change that trims harder still has to keep it.
    expect(viaChosen.text).toMatch(/context lines suppressed/)
    expect(viaCi.text).not.toMatch(/context lines suppressed/)
    // The note has to be true, and this comment used to claim "both bodies are shorter than the input" without asserting it. They were not: ripgrep omits the path prefix when the search names a single file, so every context line here arrives as a bare `12-text`, matched nothing, and survived -- the filter removed only the `--` separators and then announced 62 suppressed context lines, growing the output. Count what is actually gone and compare it against what the note claims.
    const bareContext = (s: string): number => s.split('\n').filter((l) => /^\d+-/.test(l)).length
    expect(bareContext(raw), 'the fixture must carry the single-file context shape this pins').toBeGreaterThan(50)
    expect(bareContext(viaChosen.text)).toBe(0)
    expect(viaChosen.text).toContain(`${bareContext(raw)} context lines suppressed`)
    expect(viaChosen.text.length, 'a compression that grows the output is not one').toBeLessThan(raw.length)
    // And the first match the search found is still there under its own line number.
    const firstMatch = raw.split('\n').find((l) => /^\d+:/.test(l))
    expect(firstMatch).toBeDefined()
    expect(viaChosen.text, 'the first match line must survive').toContain(firstMatch!)
  })
})

// --------------------------------------------------------------------------- GenericCIFilter — timestamp stripping ---------------------------------------------------------------------------

describe('GenericCIFilter timestamp stripping', () => {
  const f = new GenericCIFilter()

  it('strips ISO-8601 timestamps', () => {
    const out = apply(f, '2024-06-15T10:30:00.000Z Build started\n2024-06-15T10:30:01.000Z Step 1\n', ['tool', '--log'])
    expect(out).not.toContain('2024-06-15T')
    expect(out).toContain('Build started')
    expect(out).toContain('Step 1')
  })

  it('strips bracket timestamps', () => {
    const out = apply(f, '[2024-06-15T10:30:00Z] log entry\n', ['tool', '--log'])
    expect(out).not.toContain('[2024')
    expect(out).toContain('log entry')
  })
})

// PROVENANCE FORMAT-DERIVED: `kubectl logs -t/--timestamps` and `docker logs -t/--timestamps` print an RFC3339 time before each line (kubernetes.io kubectl logs reference, docker CLI logs reference: "Show timestamps"); the comma before the fraction is the Python logging `asctime` default (docs.python.org/3/library/logging.html, `2003-07-08 16:49:45,896`). The lines are shaped from those two pages, not captured.
describe('GenericCIFilter keeps the times a flag asked for', () => {
  const f = new GenericCIFilter()
  const raw = '2024-06-15T10:30:00.123456789Z first line\n2024-06-15T10:30:01.000000000Z second line\n'
  const run = (argv: string[]): string => f.apply(raw, '', 0, argv).text

  it.each([
    ['-t', ['kubectl', 'logs', '-t', 'pod-a']],
    ['--timestamps', ['docker', 'logs', '--timestamps', 'web']],
    ['-ft (f then t)', ['kubectl', 'logs', '-ft', 'pod-a']],
    ['-tf (t then f)', ['docker', 'logs', '-tf', 'web']],
    ['--timestamps=true', ['kubectl', 'logs', '--timestamps=true', 'pod-a']],
  ])('keeps the times when the command has %s', (_label, argv) => {
    const out = run(argv)
    expect(out).toContain('2024-06-15T10:30:00.123456789Z first line')
    expect(out).toContain('2024-06-15T10:30:01.000000000Z second line')
    expect(out).not.toContain('times removed')
  })

  it.each([
    ['a t inside the value of -n', ['kubectl', 'logs', '-n', 'test-ns', 'pod-a']],
    ['a t attached to the value of -n', ['kubectl', 'logs', '-ntest', 'pod-a']],
    ['a t in --tail', ['kubectl', 'logs', '--tail', '5', 'pod-a']],
    ['a t in a pod name', ['kubectl', 'logs', 'tt', 'pod-t']],
    ['a -t after --', ['kubectl', 'logs', 'pod-a', '--', '-t']],
    ['--timestamps=false', ['kubectl', 'logs', '--timestamps=false', 'pod-a']],
  ])('removes the times and says so when the command has %s', (_label, argv) => {
    const out = run(argv)
    expect(out).not.toContain('2024-06-15T')
    expect(out).toContain('first line')
    expect(out).toMatch(/times removed from 2 lines/)
  })

  it('leaves no half of a time behind when a comma comes before the fraction', () => {
    const out = f.apply('2024-06-15 10:30:00,123 INFO started\n2024-06-15 10:30:01,456 INFO done\n', '', 0, ['tool', '--log']).text
    expect(out).not.toContain(',123')
    expect(out).not.toContain(',456')
    expect(out).toContain('INFO started')
  })

  it('does not say times were removed when there were none', () => {
    const out = f.apply('plain line one\nplain line two\n', '', 0, ['tool', '--log']).text
    expect(out).not.toContain('times removed')
  })
})

// --------------------------------------------------------------------------- GenericCIFilter — ANSI stripping ---------------------------------------------------------------------------

describe('GenericCIFilter ANSI stripping', () => {
  const f = new GenericCIFilter()

  it('strips ANSI codes', () => {
    const out = apply(f, '\x1b[32mINFO\x1b[0m: build succeeded\n', ['tool', '--log'])
    expect(out).not.toContain('\x1b[')
    expect(out).toContain('build succeeded')
  })
})

// --------------------------------------------------------------------------- GenericCIFilter — DEBUG/TRACE collapsing ---------------------------------------------------------------------------

describe('GenericCIFilter DEBUG/TRACE collapsing', () => {
  const f = new GenericCIFilter()

  it('collapses 20 DEBUG lines', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `DEBUG: connecting to host ${i}`).join('\n')
    const out = apply(f, lines, ['tool', '--log'])
    expect(out).not.toContain('DEBUG: connecting')
    expect(out).toContain('collapsed 20 DEBUG/TRACE')
  })

  it('keeps INFO lines', () => {
    const out = apply(f, 'INFO: deployment complete\nINFO: pods healthy\n', ['tool', '--log'])
    expect(out).toContain('INFO: deployment complete')
    expect(out).toContain('INFO: pods healthy')
  })
})

// --------------------------------------------------------------------------- GenericCIFilter — heartbeat collapsing ---------------------------------------------------------------------------

describe('GenericCIFilter heartbeat collapsing', () => {
  const f = new GenericCIFilter()

  it('collapses heartbeat lines', () => {
    const lines = Array.from({ length: 30 }, () => 'heartbeat: alive').join('\n')
    const out = apply(f, lines, ['tool', '--log'])
    expect(out).not.toContain('heartbeat: alive')
    expect(out).toContain('heartbeat/health-check')
  })

  it('collapses health-check lines', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `health check #${i} OK`).join('\n')
    const out = apply(f, lines, ['tool', '--log'])
    expect(out).toContain('heartbeat/health-check')
  })

  it('keeps error lines past DEBUG/heartbeat', () => {
    const out = apply(
      f,
      'DEBUG: verbose noise\nError: failed to connect to database\nDEBUG: more noise\n',
      ['tool', '--log'],
    )
    expect(out).toContain('Error: failed to connect')
  })
})

// --------------------------------------------------------------------------- PreCommitFilter — dispatch ---------------------------------------------------------------------------

describe('PreCommitFilter dispatch', () => {
  it('selectFilter returns PreCommitFilter for pre-commit', () => {
    expect(selectFilter(['pre-commit', 'run', '--all-files'])).toBeInstanceOf(PreCommitFilter)
  })
})

// --------------------------------------------------------------------------- PreCommitFilter — passing hooks collapsed ---------------------------------------------------------------------------

const PC_ARGV = ['pre-commit', 'run', '--all-files']

describe('PreCommitFilter passing hooks collapsed', () => {
  const f = new PreCommitFilter()

  it('collapses Passed hooks into a sentinel', () => {
    const out = apply(
      f,
      'check yaml.....Passed\ncheck json.....Passed\ncheck toml.....Passed\nAll checks passed.\n',
      PC_ARGV,
    )
    expect(out).toContain('collapsed 3 Passed, 0 Skipped hooks')
    expect(out).not.toContain('check yaml.....Passed')
    expect(out).toContain('All checks passed.')
  })

  it('keeps Failed hook block verbatim', () => {
    const out = apply(
      f,
      'check yaml.....Passed\nflake8.....Failed\n- hook id: flake8\n- exit code: 1\n\nsrc/auth.py:10: E302 expected 2 blank lines, found 1\n',
      PC_ARGV,
      { exitCode: 1 },
    )
    expect(out).not.toContain('check yaml.....Passed')
    expect(out).toContain('flake8.....Failed')
    expect(out).toContain('- hook id: flake8')
    expect(out).toContain('- exit code: 1')
    expect(out).toContain('src/auth.py:10: E302')
  })

  it('single passing hook produces collapsed sentinel with count 1', () => {
    const out = apply(f, 'check yaml.....Passed\nAll checks passed.\n', PC_ARGV)
    expect(out).toContain('collapsed 1 Passed, 0 Skipped hooks')
  })

  it('Skipped hooks are counted separately', () => {
    const out = apply(
      f,
      'check yaml.....Passed\ncheck json.....(no files to check)Skipped\ncheck toml.....Passed\nAll checks passed.\n',
      PC_ARGV,
    )
    expect(out).toContain('collapsed 2 Passed, 1 Skipped hook')
  })

  it('mixed pass and fail: pass count before failure is correct', () => {
    const out = apply(
      f,
      'check yaml.....Passed\ncheck json.....Passed\nflake8.....Failed\n- hook id: flake8\n- exit code: 1\n\nsrc/foo.py:1: E302\n',
      PC_ARGV,
      { exitCode: 1 },
    )
    expect(out).toContain('collapsed 2 Passed, 0 Skipped')
    expect(out).toContain('flake8.....Failed')
    expect(out).toContain('src/foo.py:1: E302')
  })
})

// --------------------------------------------------------------------------- PreCommitFilter — INFO line handling ---------------------------------------------------------------------------

describe('PreCommitFilter INFO line handling', () => {
  const f = new PreCommitFilter()

  it('drops INFO lines after the first', () => {
    const out = apply(
      f,
      '[INFO] Initializing environment for git\n[INFO] Installing environment for git\n[INFO] Restored environment from cache\ncheck yaml.....Passed\nAll checks passed.\n',
      PC_ARGV,
    )
    expect(out).not.toContain('[INFO] Installing environment for git')
    expect(out).not.toContain('[INFO] Restored environment from cache')
  })

  it('keeps the first INFO line', () => {
    const out = apply(
      f,
      '[INFO] Initializing environment for git\n[INFO] Installing environment for git\ncheck yaml.....Passed\nAll checks passed.\n',
      PC_ARGV,
    )
    expect(out).toContain('[INFO] Initializing environment for git')
  })

  it('emits count of dropped INFO lines', () => {
    const out = apply(
      f,
      '[INFO] Initializing environment for git\n[INFO] Installing environment for git\n[INFO] Restored environment from cache\ncheck yaml.....Passed\nAll checks passed.\n',
      PC_ARGV,
    )
    expect(out).toContain('dropped 2 pre-commit [INFO] env-setup lines')
  })

  it('empty output returns empty string', () => {
    const out = apply(f, '', PC_ARGV)
    expect(out).toBe('')
  })
})

// --------------------------------------------------------------------------- BanditFilter — fixtures ---------------------------------------------------------------------------

const BANDIT_HIGH =
  '>> Issue: [B301:unsafe_serialize] Unsafe deserialization detected.\n' +
  '   Severity: High   Confidence: Medium\n' +
  '   CWE: CWE-502\n' +
  '   Location: src/load.py:10:4\n'

const BANDIT_MED =
  '>> Issue: [B105:hardcoded_password_string] Hardcoded password.\n' +
  '   Severity: Medium   Confidence: Medium\n' +
  '   CWE: CWE-259\n' +
  '   Location: src/config.py:5:4\n'

function banditOutput(issues: string[], nLow = 0): string {
  const parts = [
    'Run started: 2024-01-15 12:00:00.000000',
    '',
    'Test results:',
    ...issues,
  ]
  for (let i = 0; i < nLow; i++) {
    parts.push(
      `>> Issue: [B101:assert_used] Use of assert detected.\n` +
        `   Severity: Low   Confidence: High\n` +
        `   CWE: CWE-703\n` +
        `   Location: tests/test_${i}.py:3:4\n`,
    )
  }
  parts.push(
    'Code scanned:',
    '   Total lines of code: 500',
    '',
    'Total issues (by severity):',
    '   Low: 5',
    '   High: 1',
  )
  return parts.join('\n')
}

// --------------------------------------------------------------------------- BanditFilter — dispatch and basic coverage ---------------------------------------------------------------------------

describe('BanditFilter dispatch', () => {
  it('matches bandit', () => {
    expect(new BanditFilter().matches(['bandit', '-r', 'src/'])).toBe(true)
    expect(new BanditFilter().matches(['pytest'])).toBe(false)
  })

  it('selectFilter returns BanditFilter', () => {
    expect(selectFilter(['bandit', '-r', 'src/'])).toBeInstanceOf(BanditFilter)
  })
})

describe('BanditFilter output', () => {
  const f = new BanditFilter()
  const argv = ['bandit', '-r', 'src/']

  it('preserves Run started banner', () => {
    const out = apply(f, banditOutput([]), argv)
    expect(out).toContain('Run started:')
  })

  it('preserves Test results section', () => {
    const out = apply(f, banditOutput([]), argv)
    expect(out).toContain('Test results:')
  })

  it('keeps HIGH severity issues', () => {
    const out = apply(f, banditOutput([BANDIT_HIGH]), argv)
    expect(out).toContain('B301:unsafe_serialize')
  })

  it('keeps MEDIUM severity issues', () => {
    const out = apply(f, banditOutput([BANDIT_MED]), argv)
    expect(out).toContain('B105:hardcoded_password_string')
  })

  it('collapses LOW severity issues', () => {
    const out = apply(f, banditOutput([], 5), argv)
    expect(out).not.toContain('CWE-703')
    // Either a "collapsed" note or LOW mention should appear
    expect(out.toLowerCase()).toMatch(/collapsed|low/)
  })

  it('preserves Code scanned block', () => {
    const out = apply(f, banditOutput([]), argv)
    expect(out).toContain('Code scanned:')
  })

  it('preserves Total issues block', () => {
    const out = apply(f, banditOutput([]), argv)
    expect(out).toContain('Total issues')
  })

  it('drops per-file testing progress lines', () => {
    const out = apply(f, 'testing /src/foo.py\ntesting /src/bar.py\nTest results:\n', argv)
    expect(out).not.toContain('testing /src/foo.py')
  })

  it('returns empty output for empty stdout', () => {
    expect(apply(f, '', argv)).toBe('')
  })

  it('keeps a HIGH severity issue header before its numbered source-context lines', () => {
    const issueWithContext =
      '>> Issue: [B301:unsafe_serialize] Unsafe deserialization detected.\n' +
      '   Severity: High   Confidence: Medium\n' +
      '   CWE: CWE-502\n' +
      '   Location: src/load.py:10:4\n' +
      '   More Info: https://bandit.readthedocs.io/en/latest/\n' +
      '9\tdef load(data):\n' +
      '10\t    return pickle.loads(data)\n' +
      '11\t\n' +
      '--------------------------------------------------\n'
    const out = apply(f, banditOutput([issueWithContext]), argv)
    const headerIdx = out.indexOf('>> Issue: [B301:unsafe_serialize]')
    const contextIdx = out.indexOf('return pickle.loads(data)')
    expect(headerIdx).toBeGreaterThanOrEqual(0)
    expect(contextIdx).toBeGreaterThanOrEqual(0)
    expect(headerIdx).toBeLessThan(contextIdx)
  })

  it('does not leak numbered source-context lines from a collapsed LOW severity issue', () => {
    const lowIssueWithContext =
      '>> Issue: [B105:hardcoded_password_string] Possible hardcoded password.\n' +
      '   Severity: Low   Confidence: Medium\n' +
      '   CWE: CWE-259\n' +
      '   Location: ./app.py:12:8\n' +
      '   More Info: https://bandit.readthedocs.io/en/latest/\n' +
      '11\tdef foo():\n' +
      '12\t    password = "hunter2"\n' +
      '13\t    return password\n' +
      '--------------------------------------------------\n'
    const out = apply(f, banditOutput([lowIssueWithContext]), argv)
    expect(out).not.toContain('hunter2')
    expect(out).not.toContain('def foo():')
    expect(out).not.toContain('return password')
    expect(out.toLowerCase()).toMatch(/collapsed|low/)
  })

  it('does not leak the closing separator line from a collapsed LOW severity issue', () => {
    const lowIssueWithContext =
      '>> Issue: [B105:hardcoded_password_string] Possible hardcoded password.\n' +
      '   Severity: Low   Confidence: Medium\n' +
      '   CWE: CWE-259\n' +
      '   Location: ./app.py:12:8\n' +
      '11\tdef foo():\n' +
      '12\t    password = "hunter2"\n' +
      '13\t    return password\n' +
      '--------------------------------------------------\n'
    const out = apply(f, banditOutput([lowIssueWithContext]), argv)
    expect(out).not.toContain('--------------------------------------------------')
  })

  it('does not duplicate the closing separator line for a kept HIGH severity issue', () => {
    const issueWithContext =
      '>> Issue: [B301:unsafe_serialize] Unsafe deserialization detected.\n' +
      '   Severity: High   Confidence: Medium\n' +
      '   CWE: CWE-502\n' +
      '   Location: src/load.py:10:4\n' +
      '9\tdef load(data):\n' +
      '10\t    return pickle.loads(data)\n' +
      '11\t\n' +
      '--------------------------------------------------\n'
    const out = apply(f, banditOutput([issueWithContext]), argv)
    const sepCount = (out.match(/-{10,}/g) ?? []).length
    expect(sepCount).toBe(1)
  })
})

// --------------------------------------------------------------------------- TrivyFilter — fixtures ---------------------------------------------------------------------------

const TRIVY_LOGS =
  '2024-01-15T12:00:00Z INFO Need to update DB\n' +
  '2024-01-15T12:00:01Z INFO Downloading DB...\n'

const TRIVY_TABLE_HEADER =
  '+---+--+--+\n' +
  '| Library | Vulnerability ID | Severity | Installed Version |\n' +
  '+---+--+--+'

const TRIVY_TABLE_ROWS =
  '| openssl | CVE-2023-0001 | CRITICAL | 1.1.1k |\n' +
  '| libssl | CVE-2023-0002 | HIGH | 1.1.1k |\n' +
  '| zlib | CVE-2023-0003 | MEDIUM | 1.2.11 |\n' +
  '| zlib | CVE-2023-0004 | LOW | 1.2.11 |'

const TRIVY_TOTAL = 'Total: 4 (CRITICAL: 1, HIGH: 1, MEDIUM: 1, LOW: 1)'

function trivyOutput(): string {
  return TRIVY_TABLE_HEADER + '\n' + TRIVY_TABLE_ROWS + '\n+---+--+--+\n\n' + TRIVY_TOTAL
}

// --------------------------------------------------------------------------- TrivyFilter — dispatch and coverage ---------------------------------------------------------------------------

describe('TrivyFilter dispatch', () => {
  it('matches trivy', () => {
    expect(new TrivyFilter().matches(['trivy', 'image', 'nginx:latest'])).toBe(true)
    expect(new TrivyFilter().matches(['bandit'])).toBe(false)
  })

  it('selectFilter returns TrivyFilter', () => {
    expect(selectFilter(['trivy', 'fs', '.'])).toBeInstanceOf(TrivyFilter)
  })
})

describe('TrivyFilter output', () => {
  const f = new TrivyFilter()
  const argv = ['trivy', 'image', 'nginx']

  it('drops INFO/WARN log lines from stderr', () => {
    const out = apply(f, '', argv, { stderr: TRIVY_LOGS })
    // Check the actual log-line content is absent (note text may say INFO/WARN)
    expect(out).not.toContain('Need to update DB')
    expect(out).not.toContain('Downloading DB')
  })

  it('keeps CRITICAL severity rows', () => {
    const out = apply(f, trivyOutput(), argv)
    expect(out).toContain('CVE-2023-0001')
  })

  it('keeps HIGH severity rows', () => {
    const out = apply(f, trivyOutput(), argv)
    expect(out).toContain('CVE-2023-0002')
  })

  it('collapses MEDIUM severity rows', () => {
    const out = apply(f, trivyOutput(), argv)
    expect(out).not.toContain('CVE-2023-0003')
  })

  it('collapses LOW severity rows', () => {
    const out = apply(f, trivyOutput(), argv)
    expect(out).not.toContain('CVE-2023-0004')
  })

  it('preserves Total summary', () => {
    const out = apply(f, trivyOutput(), argv)
    expect(out).toContain('Total:')
  })

  it('preserves no-vulnerability message', () => {
    const out = apply(f, 'No vulnerabilities found\n', argv)
    expect(out).toContain('No vulnerabilities')
  })

  it('returns empty output for empty stdout', () => {
    expect(apply(f, '', argv)).toBe('')
  })
})

// --------------------------------------------------------------------------- SnykFilter — fixtures ---------------------------------------------------------------------------

const TC = '├─ '
const TE = '└─ '
const TV = '│  '
const VX = '✗'
const CK = '✔'

function snykTree(extras = 0): string {
  const lines = [
    'my-project@1.0.0',
    TC + 'express@4.18.2',
    TV + TC + 'body-parser@1.20.1',
    TV + TE + 'debug@2.6.9',
    TC + 'lodash@4.17.21',
    TE + 'moment@2.29.4',
  ]
  for (let i = 0; i < extras; i++) {
    lines.push(TC + `extra-pkg-${i}@1.0.${i}`)
  }
  return lines.join('\n')
}

function snykOutput(extras = 0): string {
  return (
    'Testing my-project...\n\n' +
    snykTree(extras) +
    '\n\n' +
    VX +
    ' High severity vulnerability found in lodash\n' +
    '  Description: Prototype Pollution\n' +
    '  More about this vulnerability:\n' +
    '    https://snyk.io/vuln/SNYK-JS-LODASH\n\n' +
    CK +
    ' 0 unique vulnerabilities\n' +
    VX +
    ' 1 issues found\n'
  )
}

// --------------------------------------------------------------------------- SnykFilter — dispatch and coverage ---------------------------------------------------------------------------

describe('SnykFilter dispatch', () => {
  it('matches snyk', () => {
    expect(new SnykFilter().matches(['snyk', 'test'])).toBe(true)
    expect(new SnykFilter().matches(['trivy'])).toBe(false)
  })

  it('selectFilter returns SnykFilter', () => {
    expect(selectFilter(['snyk', 'test'])).toBeInstanceOf(SnykFilter)
  })
})

describe('SnykFilter output', () => {
  const f = new SnykFilter()
  const argv = ['snyk', 'test']

  it('keeps first Testing line', () => {
    const out = apply(f, snykOutput(), argv)
    expect(out).toContain('Testing my-project')
  })

  it('drops duplicate Testing lines', () => {
    const out = apply(f, 'Testing foo...\nTesting bar...\n' + CK + ' 0 unique vulnerabilities\n', argv)
    expect(out.split('Testing').length - 1).toBe(1)
  })

  it('collapses deep dependency tree', () => {
    const out = apply(f, snykOutput(30), argv)
    expect(out.toLowerCase()).toMatch(/collapsed|dependency tree/)
  })

  it('keeps vulnerability header', () => {
    const out = apply(f, snykOutput(), argv)
    expect(out).toContain('High severity')
    expect(out).toContain('lodash')
  })

  it('collapses More about URLs', () => {
    const out = apply(f, snykOutput(), argv)
    expect(out).not.toContain('More about this vulnerability:')
  })

  // Regression: the license-line branch was checked before the code that closes out an open "More about" run, so a license line immediately following a "More about"/URL block skipped the flush entirely, silently dropping the '[token-goat: collapsed N ...]' marker for that run.
  it('flushes a pending More-about run before a license line, not after', () => {
    const input =
      'Testing /some/project\n' +
      'More about this vulnerability:\n' +
      '  https://snyk.io/vuln/SNYK-JS-1\n' +
      'License information for foo-pkg: MIT\n' +
      'Some trailing context line\n'
    const out = apply(f, input, argv)
    expect(out).toContain("collapsed 2 'More about' URL lines")
    expect(out).toContain('License information for foo-pkg: MIT')
    const collapsedIdx = out.indexOf("collapsed 2 'More about'")
    const licenseIdx = out.indexOf('License information for foo-pkg: MIT')
    expect(collapsedIdx).toBeLessThan(licenseIdx)
  })

  // Regression: _SNYK_TREE_LINE_RE treated ANY indented line as a dependency tree line, so snyk's two-space-indented vulnerability details and the "Issues to fix by upgrading:" remediation lines were charged against the 10-line tree budget and, past it, discarded under a marker calling them "dependency tree lines". The upgrade instructions are the whole point of running snyk test.
  it('keeps every vulnerability detail and remediation line, none charged to the tree budget', () => {
    const input =
      'Testing /home/u/proj...\n' +
      '\n' +
      'Tested 412 dependencies for known issues, found 3 issues, 3 vulnerable paths.\n' +
      '\n' +
      VX +
      ' High severity vulnerability found in tar\n' +
      '  Description: Arbitrary File Overwrite\n' +
      '  Introduced through: tar@4.4.13\n' +
      '  From: tar@4.4.13\n' +
      '  Fixed in: 4.4.15, 5.0.7, 6.1.2\n' +
      '\n' +
      VX +
      ' Medium severity vulnerability found in lodash\n' +
      '  Description: Prototype Pollution\n' +
      '  Introduced through: lodash@4.17.11\n' +
      '  From: lodash@4.17.11\n' +
      '  Fixed in: 4.17.21\n' +
      '\n' +
      VX +
      ' Low severity vulnerability found in minimist\n' +
      '  Description: Prototype Pollution\n' +
      '  Introduced through: minimist@1.2.0\n' +
      '  From: minimist@1.2.0\n' +
      '  Fixed in: 1.2.3\n' +
      '\n' +
      'Issues to fix by upgrading:\n' +
      '\n' +
      '  Upgrade tar@4.4.13 to tar@6.1.2 to fix\n' +
      '  Upgrade lodash@4.17.11 to lodash@4.17.21 to fix\n' +
      '  Upgrade minimist@1.2.0 to minimist@1.2.3 to fix\n'
    const out = apply(f, input, argv)
    expect(out.split('\n')).toEqual([
      'Testing /home/u/proj...',
      '',
      'Tested 412 dependencies for known issues, found 3 issues, 3 vulnerable paths.',
      '',
      VX + ' High severity vulnerability found in tar',
      '  Description: Arbitrary File Overwrite',
      '  Introduced through: tar@4.4.13',
      '  From: tar@4.4.13',
      '  Fixed in: 4.4.15, 5.0.7, 6.1.2',
      '',
      VX + ' Medium severity vulnerability found in lodash',
      '  Description: Prototype Pollution',
      '  Introduced through: lodash@4.17.11',
      '  From: lodash@4.17.11',
      '  Fixed in: 4.17.21',
      '',
      VX + ' Low severity vulnerability found in minimist',
      '  Description: Prototype Pollution',
      '  Introduced through: minimist@1.2.0',
      '  From: minimist@1.2.0',
      '  Fixed in: 1.2.3',
      '',
      'Issues to fix by upgrading:',
      '',
      '  Upgrade tar@4.4.13 to tar@6.1.2 to fix',
      '  Upgrade lodash@4.17.11 to lodash@4.17.21 to fix',
      '  Upgrade minimist@1.2.0 to minimist@1.2.3 to fix',
    ])
  })

  // Control for the test above: narrowing the tree regex must not stop the filter collapsing a genuine box-drawing dependency tree.
  it('still collapses a real box-drawing dependency tree past 10 lines', () => {
    const out = apply(f, snykOutput(30), argv)
    expect(out).toContain('[token-goat: +25 dependency tree lines collapsed]')
    expect(out).not.toContain('extra-pkg-29')
    expect(out).toContain(TC + 'extra-pkg-0@1.0.0')
  })

  it('keeps summary line', () => {
    const out = apply(f, snykOutput(), argv)
    expect(out).toMatch(/unique vulnerabilities|issues found/)
  })

  it('keeps license issue lines', () => {
    const out = apply(f, 'Testing foo...\nLicense issue found in bar@1.0.0\n' + CK + ' 0 unique\n', argv)
    expect(out).toContain('License issue')
  })

  it('returns empty output for empty stdout', () => {
    expect(apply(f, '', argv)).toBe('')
  })
})

// --------------------------------------------------------------------------- SemgrepFilter — fixtures ---------------------------------------------------------------------------

const SG_SCANNING = 'Scanning 42 files...'
const SG_SUMMARY = 'Ran 100 rules on 42 files: 3 findings.'

function sgOutput(n = 1): string {
  const parts = [SG_SCANNING, '']
  for (let i = 0; i < n; i++) {
    parts.push(
      'python.security.audit.exec-used.exec-used\n' +
        `  src/file_${i}.py:${10 + i}:5:\n` +
        `    ${10 + i} |     run_code(user_input)\n` +
        '    Details: https://semgrep.dev/r/python.security.audit.exec-used.exec-used\n',
    )
  }
  parts.push(SG_SUMMARY)
  return parts.join('\n')
}

// --------------------------------------------------------------------------- SemgrepFilter — dispatch and coverage ---------------------------------------------------------------------------

describe('SemgrepFilter dispatch', () => {
  it('matches semgrep', () => {
    expect(new SemgrepFilter().matches(['semgrep', '--config', 'p/python'])).toBe(true)
    expect(new SemgrepFilter().matches(['bandit'])).toBe(false)
  })

  it('selectFilter returns SemgrepFilter', () => {
    expect(selectFilter(['semgrep', '--config', 'auto'])).toBeInstanceOf(SemgrepFilter)
  })
})

describe('SemgrepFilter output', () => {
  const f = new SemgrepFilter()
  const argv = ['semgrep']

  it('keeps scanning banner', () => {
    const out = apply(f, sgOutput(), argv)
    expect(out).toContain('Scanning 42 files')
  })

  it('drops duplicate scanning banners', () => {
    const out = apply(f, 'Scanning 10 files...\nScanning 20 files...\n' + SG_SUMMARY, argv)
    expect(out.split('Scanning').length - 1).toBe(1)
  })

  it('keeps rule match snippet', () => {
    const out = apply(f, sgOutput(1), argv)
    expect(out).toContain('exec-used')
  })

  it('drops Details URLs', () => {
    const out = apply(f, sgOutput(1), argv)
    expect(out).not.toContain('Details: https://semgrep.dev')
  })

  it('collapses beyond 3 instances of the same rule', () => {
    const out = apply(f, sgOutput(10), argv)
    expect(out.toLowerCase()).toMatch(/collapsed|additional/)
  })

  it('keeps first 3 instances and drops 4th and 5th', () => {
    const out = apply(f, sgOutput(5), argv)
    expect(out).toContain('src/file_0.py')
    expect(out).toContain('src/file_1.py')
    expect(out).toContain('src/file_2.py')
    expect(out).not.toContain('src/file_3.py')
    expect(out).not.toContain('src/file_4.py')
  })

  it('keeps summary line', () => {
    const out = apply(f, sgOutput(), argv)
    expect(out).toContain('Ran 100 rules')
  })

  it('returns empty output for empty stdout', () => {
    expect(apply(f, '', argv)).toBe('')
  })
})

// --------------------------------------------------------------------------- Registry — CI_FILTERS array ordering and registration ---------------------------------------------------------------------------

describe('CI_FILTERS registry', () => {
  it('GhRunLogFilter precedes GhFilter in CI_FILTERS', () => {
    const runLogIdx = CI_FILTERS.findIndex((f) => f instanceof GhRunLogFilter)
    const ghIdx = CI_FILTERS.findIndex((f) => f instanceof GhFilter)
    expect(runLogIdx).toBeGreaterThanOrEqual(0)
    expect(ghIdx).toBeGreaterThan(runLogIdx)
  })

  it('GenericCIFilter is last in CI_FILTERS', () => {
    const last = CI_FILTERS[CI_FILTERS.length - 1]
    expect(last).toBeInstanceOf(GenericCIFilter)
  })

  it('all nine filters are present in CI_FILTERS', () => {
    const classes = [
      GhRunLogFilter,
      GhFilter,
      ActFilter,
      GenericCIFilter,
      PreCommitFilter,
      BanditFilter,
      TrivyFilter,
      SnykFilter,
      SemgrepFilter,
    ]
    for (const Cls of classes) {
      expect(CI_FILTERS.some((f) => f instanceof Cls)).toBe(true)
    }
  })

  it('selectFilter dispatches bandit', () => {
    expect(selectFilter(['bandit', '-r', '.'])).toBeInstanceOf(BanditFilter)
  })

  it('selectFilter dispatches trivy', () => {
    expect(selectFilter(['trivy', 'image', 'alpine:3.18'])).toBeInstanceOf(TrivyFilter)
  })

  it('selectFilter dispatches snyk', () => {
    expect(selectFilter(['snyk', 'test', '--all-projects'])).toBeInstanceOf(SnykFilter)
  })

  it('selectFilter dispatches semgrep', () => {
    expect(selectFilter(['semgrep', '--config', 'auto', '.'])).toBeInstanceOf(SemgrepFilter)
  })

  it('selectFilter dispatches pre-commit', () => {
    expect(selectFilter(['pre-commit', 'run'])).toBeInstanceOf(PreCommitFilter)
  })

  it('selectFilter dispatches act', () => {
    expect(selectFilter(['act', '-j', 'build'])).toBeInstanceOf(ActFilter)
  })
})

// --------------------------------------------------------------------------- Residue regression: collapsing a LOW block must not leave its dashed rule stranded next to the previous block's own rule. ---------------------------------------------------------------------------

describe('BanditFilter separator hygiene, driven from the real 1.9.4 capture', () => {
  const raw = readFileSync(
    join(__dirname, 'fixtures', 'tool_output', 'bandit-1.9.4-recursive.txt'),
    'utf-8',
  )
  const detected = detectFromCommand('bandit -r insecure.py insecure2.py')
  const body = detected!.filter.compress(raw, '', 1, detected!.argv)
  const isRule = (l: string): boolean => /^-{10,}\s*$/.test(l)

  it('selects the bandit filter for the capture', () => {
    expect(detected?.filter.name).toBe('bandit')
  })

  it('collapses exactly the four LOW blocks the capture contains', () => {
    // Derived from the fixture: `grep -c 'Severity: Low'` is 4 (B404 and B101, once per module).
    expect(raw.split('\n').filter((l) => /Severity:\s+Low/.test(l)).length).toBe(4)
    expect(body).toContain('collapsed 4 LOW severity issue blocks')
  })

  it('leaves no two dashed rules adjacent', () => {
    const lines = body.split('\n')
    const doubled = lines
      .map((l, i) => (i > 0 && isRule(l) && isRule(lines[i - 1]!) ? i + 1 : -1))
      .filter((i) => i > 0)
    expect(doubled).toEqual([])
  })

  it('emits one dashed rule per surviving finding, matching the raw report shape', () => {
    // The raw capture prints one rule after each of its 14 findings; 4 are collapsed, so 10 must remain. A stranded rule would push this to 14.
    expect(raw.split('\n').filter(isRule).length).toBe(14)
    expect(body.split('\n').filter(isRule).length).toBe(10)
  })

  it('keeps a dashed rule that no collapse is responsible for', () => {
    // Control for over-fixing: a report with no LOW block at all must keep every rule it started with.
    const highOnly = raw
      .split('\n')
      .filter((l) => !/Severity:\s+Low/.test(l))
      .join('\n')
      .replace(/>> Issue: \[B404[^\n]*\n/g, '')
      .replace(/>> Issue: \[B101[^\n]*\n/g, '')
    const out = detected!.filter.compress(highOnly, '', 1, detected!.argv)
    expect(out).not.toContain('LOW severity issue block')
    expect(out.split('\n').filter(isRule).length).toBe(highOnly.split('\n').filter(isRule).length)
  })
})
