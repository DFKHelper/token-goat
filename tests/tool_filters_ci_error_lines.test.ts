/** Error lines and file text stay intact in the CI filter family: trivy ERROR/FATAL log lines, a file printed by cat/head/tail, gh global flags before `run view`, semgrep error lines past the per-rule cap, ansible-lint location lines. */
import { describe, expect, it } from 'vitest'

import { AnsibleFilter } from '../src/tool_filters/cloud.js'
import { GenericCIFilter, GhRunLogFilter, SemgrepFilter, TrivyFilter } from '../src/tool_filters/ci.js'
import { selectFilter } from '../src/tool_filters/dispatch.js'
import { ghCopilotFilter } from '../src/tool_filters/ai_clis.js'

function run(
  filter: { compress: (a: string, b: string, c: number, d: string[]) => string },
  stdout: string,
  argv: string[],
  stderr = '',
  exitCode = 0,
): string {
  return filter.compress(stdout, stderr, exitCode, argv)
}

describe('TrivyFilter keeps ERROR and FATAL log lines', () => {
  // PROVENANCE: HAND-DERIVED. Timestamp-level-message lines in the shape the filter's own INFO fixtures use (tests/tool_filters_ci.test.ts TRIVY_LOGS); the wanted behaviour (an ERROR line is the reason a scan failed) is computed from the task, not from the matcher.
  const stderr =
    '2024-01-15T12:00:00Z\tINFO\tNeed to update DB\n' +
    '2024-01-15T12:00:01Z\tERROR\tunable to initialize a scanner: authentication required\n' +
    '2024-01-15T12:00:02Z\tFATAL\timage scan error: scan error\n'

  it('keeps the ERROR and FATAL lines and drops the INFO line', () => {
    const out = run(new TrivyFilter(), '', ['trivy', 'image', 'nginx'], stderr, 1)
    expect(out).toContain('authentication required')
    expect(out).toContain('image scan error')
    expect(out).not.toContain('Need to update DB')
  })

  it('names only the levels it drops in the note', () => {
    const out = run(new TrivyFilter(), '', ['trivy', 'image', 'nginx'], stderr, 1)
    expect(out).toMatch(/dropped 1 Trivy INFO\/WARN\/DEBUG log line/)
  })
})

describe('GenericCIFilter claims a command by whole words and leaves printed files alone', () => {
  const f = new GenericCIFilter()

  it('does not claim cat of a file whose name contains workflow or logs', () => {
    expect(f.matches(['cat', 'deployment-workflow.md'])).toBe(false)
    expect(f.matches(['cat', 'changelogs.md'])).toBe(false)
    expect(selectFilter(['cat', 'deployment-workflow.md'])).not.toBeInstanceOf(GenericCIFilter)
    expect(selectFilter(['cat', 'changelogs.md'])).not.toBeInstanceOf(GenericCIFilter)
  })

  it('does not claim a file printer for any of its spellings unless the file is a log', () => {
    for (const printer of ['head', 'tail', 'less', 'bat', 'type', 'Get-Content', 'sed', 'awk']) {
      expect(f.matches([printer, 'docs/pipeline-notes.md']), printer).toBe(false)
      expect(f.matches([printer, 'workflow']), `${printer} of a file named workflow`).toBe(false)
    }
  })

  it('claims a printer of a log file that names a keyword word', () => {
    expect(f.matches(['tail', '-n', '200', 'logs', 'build/ci.log'])).toBe(true)
  })

  it('matches whole argument words, not substrings', () => {
    expect(f.matches(['tool', 'prepipelined', 'x'])).toBe(false)
    expect(f.matches(['tool', 'workflows-ng'])).toBe(false)
    expect(f.matches(['tool', 'workflow', 'run'])).toBe(true)
    expect(f.matches(['some-ci-tool', 'run', '--log-level', 'debug'])).toBe(true)
    expect(f.matches(['some-ci-tool', '--log=build'])).toBe(true)
  })
})

describe('gh global flags before the subcommand', () => {
  // PROVENANCE: HAND-DERIVED. `-R/--repo` is a documented gh persistent flag taking a value; the argv is the command from the task.
  it('GhRunLogFilter sees `gh -R owner/repo run view 123 --log`', () => {
    const f = new GhRunLogFilter()
    expect(f.matches(['gh', '-R', 'owner/repo', 'run', 'view', '123', '--log'])).toBe(true)
    expect(f.matches(['gh', '--repo', 'owner/repo', 'run', 'view', '123', '--log-failed'])).toBe(true)
    expect(selectFilter(['gh', '-R', 'owner/repo', 'run', 'view', '123', '--log'])).toBeInstanceOf(GhRunLogFilter)
  })

  it('gh copilot is still seen behind a global flag', () => {
    expect(ghCopilotFilter.matches(['gh', '-R', 'owner/repo', 'copilot', 'explain', 'x'])).toBe(true)
  })
})

describe('SemgrepFilter keeps error lines past the per-rule cap', () => {
  // PROVENANCE: HAND-DERIVED. Block layout copied from the SemgrepFilter fixtures in tests/tool_filters_ci.test.ts (rule id line, indented location, snippet row, Details URL); the trailing error line is the wanted-to-survive text.
  const block = (i: number): string =>
    'python.security.audit.exec-used.exec-used\n' +
    `  src/file_${i}.py:${10 + i}:5:\n` +
    `    ${10 + i} |     run_code(user_input)\n` +
    '    Details: https://semgrep.dev/r/python.security.audit.exec-used.exec-used\n'

  it('keeps an error line that follows a suppressed block', () => {
    const stdout =
      ['Scanning 42 files...', '', block(0), block(1), block(2), block(3) + 'Error: scan aborted, out of memory', '', 'Ran 100 rules on 42 files: 4 findings.'].join('\n')
    const out = run(new SemgrepFilter(), stdout, ['semgrep', 'scan'])
    expect(out).toContain('Error: scan aborted, out of memory')
    expect(out).toContain('1 additional match')
    expect(out).not.toContain('src/file_3.py')
  })
})

describe('AnsibleFilter keeps the location line with its rule', () => {
  // PROVENANCE: FORMAT-DERIVED. Two-line record of the default formatter: `tag: message` then `path:position [details]`, read from ansible-lint src/ansiblelint/formatters/__init__.py class Formatter.apply (lines 65-79) and errors.py MatchError.position ("line" or "line:column"), both fetched from github.com/ansible/ansible-lint main on 2026-12-26.
  const rec = (rule: string, file: string, line: number): string =>
    `${rule}: All tasks should be named.\n${file}:${line}:3 Task/Handler: do a thing\n`

  it('keeps each location line directly under its rule line', () => {
    const stdout = [rec('name[missing]', 'a.yml', 5), rec('yaml[truthy]', 'b.yml', 7)].join('\n')
    const out = run(new AnsibleFilter(), stdout, ['ansible-lint', 'play'], '', 2).split('\n')
    const i = out.findIndex((l) => l.startsWith('name[missing]:'))
    expect(out[i + 1]).toBe('a.yml:5:3 Task/Handler: do a thing')
    const j = out.findIndex((l) => l.startsWith('yaml[truthy]:'))
    expect(out[j + 1]).toBe('b.yml:7:3 Task/Handler: do a thing')
  })

  it('counts records, not lines, when it elides repeats', () => {
    const stdout = [1, 2, 3, 4, 5].map((n) => rec('name[missing]', `p${n}.yml`, n)).join('\n')
    const out = run(new AnsibleFilter(), stdout, ['ansible-lint', 'play'], '', 2)
    expect(out).toContain('p3.yml:3:3')
    expect(out).not.toContain('p4.yml')
    expect(out).toContain('2 more occurrences of name[missing] elided')
  })
})
