// A command with an assignment or a launcher in front is shortened by the rules of its own tool, read from its own words (w401 bug 2).

import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'

import { resolveFilter } from '../src/bash_runner.js'
import { compressOutput, detectFromCommand, selectFilter } from '../src/tool_filters/index.js'
import { selectFilterMatch } from '../src/tool_filters/dispatch.js'

// PROVENANCE FORMAT-DERIVED: header wording from hashicorp/terraform v1.9.8 internal/command/jsonformat/plan.go; no plan could be captured without a provider and credentials.
function terraformPlan(): string {
  const filler = Array.from({ length: 60 }, (_, i) => `      ~ attr_${i} = "old" -> "new"`)
  return [
    'Terraform used the selected providers to generate the following execution plan.',
    '',
    '  # aws_s3_bucket.logs will be updated in-place',
    '  ~ resource "aws_s3_bucket" "logs" {',
    ...filler.slice(0, 30),
    '    }',
    '',
    '  # aws_instance.old will be destroyed',
    '  - resource "aws_instance" "old" {',
    ...filler.slice(30),
    '    }',
    '',
    'Plan: 0 to add, 1 to change, 1 to destroy.',
  ].join('\n')
}

// PROVENANCE FORMAT-DERIVED: `git grep -n` prints `LINENO:TEXT` for a single named file, per git-grep(1) https://git-scm.com/docs/git-grep ; the long run is built by repetition.
function singleFileGrep(): string {
  return Array.from({ length: 45 }, (_, i) => `${i + 10}:  const needle${i} = compute(${i})`).join('\n')
}

// PROVENANCE FORMAT-DERIVED: line shapes from Surefire console output, https://maven.apache.org/surefire/maven-surefire-plugin/ ; the middle test class is the line a head-and-tail cut would drop.
function mavenTest(): string {
  const classes = Array.from({ length: 14 }, (_, i) => [
    `[INFO] Running com.acme.Suite${i}Test`,
    `[INFO] Tests run: ${i + 2}, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.0${i} s -- in com.acme.Suite${i}Test`,
  ]).flat()
  return ['[INFO] Scanning for projects...', '[INFO] -------------------------------------------------------', ' T E S T S', ...classes, '[INFO] ', '[INFO] Results:', '[INFO] Tests run: 119, Failures: 0, Errors: 0, Skipped: 0', '[INFO] BUILD SUCCESS'].join('\n')
}

// PROVENANCE FORMAT-DERIVED: the Angular CLI application-builder build output, https://angular.dev/tools/cli/build ; progress lines are the shape NG_BUILD_PROGRESS_RE names.
function angularBuild(): string {
  const rows = Array.from({ length: 14 }, (_, i) => `chunk-${i}.js | lazy-${i} | ${i + 1}.0 kB`)
  return ['Initial chunk files   | Names | Raw size', ...rows, '', 'Application bundle generation complete. [4.2 seconds]'].join('\n')
}

interface Row {
  label: string
  prefixed: string
  bare: string
  output: string
  mustShow?: string
}

const ROWS: Row[] = [
  { label: 'terraform plan behind an assignment', prefixed: 'AWS_PROFILE=dev terraform plan', bare: 'terraform plan', output: terraformPlan(), mustShow: '# aws_instance.old will be destroyed' },
  { label: 'git grep in another folder behind an assignment', prefixed: 'GIT_PAGER=cat git -C ../other grep -n needle src/one.ts', bare: 'git -C ../other grep -n needle src/one.ts', output: singleFileGrep() },
  { label: 'maven test behind an assignment', prefixed: 'JAVA_HOME=/opt/jdk mvn test', bare: 'mvn test', output: mavenTest(), mustShow: 'Suite7Test' },
  { label: 'angular build behind a package launcher', prefixed: 'npx ng build', bare: 'ng build', output: angularBuild() },
]

function shorten(command: string, output: string): string {
  const { filter, argv } = resolveFilter(command, undefined, tmpdir())
  expect(filter, command).not.toBeNull()
  return compressOutput(filter!, output, '', 0, argv).text
}

describe('a prefixed command is shortened as its bare spelling is', () => {
  for (const row of ROWS) {
    it(`${row.label}: resolveFilter route`, () => {
      expect(shorten(row.prefixed, row.output)).toBe(shorten(row.bare, row.output))
    })
    it(`${row.label}: detectFromCommand route`, () => {
      const prefixed = detectFromCommand(row.prefixed, tmpdir())!
      const bare = detectFromCommand(row.bare, tmpdir())!
      expect(compressOutput(prefixed.filter, row.output, '', 0, prefixed.argv).text).toBe(compressOutput(bare.filter, row.output, '', 0, bare.argv).text)
    })
    it(`${row.label}: named filter route`, () => {
      const { filter: named } = resolveFilter(row.bare, undefined, tmpdir())
      const { filter, argv } = resolveFilter(row.prefixed, named!.name, tmpdir())
      const bare = resolveFilter(row.bare, named!.name, tmpdir())
      expect(compressOutput(filter!, row.output, '', 0, argv).text).toBe(compressOutput(bare.filter!, row.output, '', 0, bare.argv).text)
    })
    if (row.mustShow !== undefined) {
      it(`${row.label}: the row the reader needs is shown`, () => {
        expect(shorten(row.prefixed, row.output)).toContain(row.mustShow!)
      })
    }
  }
})

describe('selectFilterMatch', () => {
  it('returns the words it matched on, the same filter selectFilter picks', () => {
    const match = selectFilterMatch(['AWS_PROFILE=dev', 'sudo', 'terraform', 'plan'])
    expect(match?.filter.name).toBe('terraform')
    expect(match?.argv).toEqual(['terraform', 'plan'])
    expect(selectFilter(['AWS_PROFILE=dev', 'sudo', 'terraform', 'plan'])?.name).toBe('terraform')
  })

  it('peels a leading cd and returns null for a command no filter claims', () => {
    expect(selectFilterMatch(['cd', 'dir', '&&', 'FOO=1', 'terraform', 'plan'])?.argv).toEqual(['terraform', 'plan'])
    expect(selectFilterMatch(['definitely-not-a-tool-w401'])).toBeNull()
  })
})
