// Cloud filters keep log text and plan headers: gcloud log reads, terraform show of a saved plan, aws logs containing a pipe, and short JSON lists.

import { describe, expect, it } from 'vitest'

import { TerraformFilter } from '../src/tool_filters/cloud.js'
import { AwsCliFilter, GcloudFilter } from '../src/tool_filters/cloud_providers.js'

// PROVENANCE FORMAT-DERIVED: gcloud prints one `---`-prefixed YAML document per log entry with insertId, logName, severity, textPayload and timestamp keys (LogEntry fields from https://cloud.google.com/logging/docs/reference/v2/rest/v2/LogEntry); no real capture is at hand.
function gcloudLogEntries(count: number, errorAt: number): string {
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    out.push(
      '---',
      `insertId: id-${i}`,
      'logName: projects/demo/logs/app',
      `severity: ${i === errorAt ? 'ERROR' : 'INFO'}`,
      `textPayload: ${i === errorAt ? 'payment gateway refused card 4242: timeout after 30s' : `request ${i} served: ok`}`,
      `timestamp: '2026-01-01T00:00:${String(i).padStart(2, '0')}Z'`,
    )
  }
  return out.join('\n')
}

describe('gcloud log reading', () => {
  const READ_COMMANDS: string[][] = [
    ['gcloud', 'logging', 'read', 'severity>=ERROR', '--limit=5'],
    ['gcloud', 'beta', 'logging', 'read', 'resource.type=gce_instance'],
    ['gcloud', 'logging', 'tail', 'severity>=ERROR'],
    ['gcloud', 'app', 'logs', 'read', '--service=default'],
    ['gcloud', 'functions', 'logs', 'read', 'my-fn'],
    ['gcloud', 'run', 'services', 'logs', 'read', 'my-svc'],
  ]
  for (const argv of READ_COMMANDS) {
    it(`keeps every log entry of ${argv.slice(1, 4).join(' ')}`, () => {
      const stdout = gcloudLogEntries(6, 3)
      const { text } = new GcloudFilter().apply(stdout, '', 0, argv)
      expect(text).not.toContain('[Resource description:')
      expect(text).toContain('textPayload: payment gateway refused card 4242: timeout after 30s')
      expect(text).toContain('textPayload: request 5 served: ok')
    })
  }

  it('still folds a repeated resource listing', () => {
    const one = (n: number) => ['---', `name: vm-${n}`, 'zone: us-central1-a', 'status: RUNNING', 'labels:', '  env: prod', 'disks:', '- boot: true']
    const stdout = [...one(1), ...one(2), ...one(3)].join('\n')
    const { text } = new GcloudFilter().apply(stdout, '', 0, ['gcloud', 'compute', 'instances', 'list', '--format=yaml'])
    expect(text).toContain('[Resource description:')
  })

  it('does not take a logs word held in a flag value for the log command', () => {
    const one = (n: number) => ['---', `name: vm-${n}`, 'zone: us-central1-a', 'status: RUNNING', 'labels:', '  env: prod', 'disks:', '- boot: true']
    const stdout = [...one(1), ...one(2), ...one(3)].join('\n')
    const argv = ['gcloud', 'compute', 'instances', 'list', '--format=yaml', '--project', 'logging', '--filter', 'read']
    const { text } = new GcloudFilter().apply(stdout, '', 0, argv)
    expect(text).toContain('[Resource description:')
  })
})

// PROVENANCE FORMAT-DERIVED: wording from hashicorp/terraform internal/command/jsonformat/plan.go, the same renderer `terraform plan` and `terraform show <planfile>` use; no real capture is at hand.
function savedPlan(): string {
  const filler = (n: number) => Array.from({ length: 12 }, (_, i) => `      ~ attr_${n}_${i} = "old" -> "new"`)
  return [
    'Terraform used the selected providers to generate the following execution plan.',
    'Resource actions are indicated with the following symbols:',
    '',
    'Terraform will perform the following actions:',
    '',
    '  # aws_db_instance.prod must be replaced',
    '-/+ resource "aws_db_instance" "prod" {',
    ...filler(1),
    '    }',
    '',
    '  # aws_instance.web will be updated in-place',
    '  ~ resource "aws_instance" "web" {',
    ...filler(2),
    '    }',
    '',
    '  # aws_s3_bucket.logs will be destroyed',
    '  - resource "aws_s3_bucket" "logs" {',
    ...filler(3),
    '    }',
    '',
    'Plan: 1 to add, 1 to change, 2 to destroy.',
  ].join('\n')
}

describe('terraform show of a saved plan', () => {
  it('keeps every resource action header', () => {
    const out = new TerraformFilter().apply(savedPlan(), '', 0, ['terraform', 'show', 'tfplan']).text
    expect(out).toContain('# aws_db_instance.prod must be replaced')
    expect(out).toContain('# aws_instance.web will be updated in-place')
    expect(out).toContain('# aws_s3_bucket.logs will be destroyed')
    expect(out).toContain('Plan: 1 to add, 1 to change, 2 to destroy.')
  })

  it('still cuts a long state file to its head and tail', () => {
    // PROVENANCE HAND-DERIVED: `terraform show` of state prints `# address:` headers and `attr = value` lines.
    const state = Array.from({ length: 80 }, (_, i) => `    attr_${i} = "value"`).join('\n')
    const out = new TerraformFilter().apply(state, '', 0, ['terraform', 'show']).text
    expect(out).toContain('more lines elided by token-goat')
    expect(out).not.toContain('attr_40 ')
  })
})

describe('aws log text with a pipe', () => {
  it('keeps the newest lines of a log that holds a pipe character', () => {
    // PROVENANCE HAND-DERIVED: `aws logs tail` prints one event per line: timestamp, stream, message; a message may hold a pipe.
    const lines = Array.from({ length: 60 }, (_, i) => `2026-01-01T00:00:${String(i).padStart(2, '0')} stream ${i === 10 ? 'cmd a | grep b failed' : `event ${i} ok`}`)
    const { text } = new AwsCliFilter().apply(lines.join('\n'), '', 0, ['aws', 'logs', 'tail', '/app'])
    expect(text).toContain('event 59 ok')
    expect(text).toContain('cmd a | grep b failed')
    expect(text).not.toContain('more rows')
  })

  it('still cuts a real table of 100 rows', () => {
    const header = ['-'.repeat(60), `|${' '.repeat(20)}ListObjectsV2${' '.repeat(25)}|`, `+${'-'.repeat(58)}+`]
    const rows = Array.from({ length: 100 }, (_, i) => `|  key-${i}.dat  |  2024-01-01  |  ${i}  |`)
    const { text } = new AwsCliFilter().apply([...header, ...rows].join('\n'), '', 0, ['aws', 's3api', 'list-objects-v2', '--output', 'table'])
    expect(text).toContain('more rows')
    expect(text).not.toContain('key-99.dat')
  })
})

describe('aws JSON lists cut only when it pays', () => {
  it('leaves a short list of names whole', () => {
    // PROVENANCE HAND-DERIVED: shape of `aws iam list-users --query` style output, twelve short names.
    const doc = JSON.stringify({ Names: Array.from({ length: 12 }, (_, i) => `user-${i}`) }, null, 2)
    const { text } = new AwsCliFilter().apply(doc, '', 0, ['aws', 'iam', 'list-user-names'])
    expect(text).toContain('user-11')
    expect(text).not.toContain('showing first')
  })

  it('still cuts a list of 200 long items', () => {
    const doc = JSON.stringify({ Items: Array.from({ length: 200 }, (_, i) => ({ Id: `item-${i}`, Description: 'x'.repeat(80) })) }, null, 2)
    const { text } = new AwsCliFilter().apply(doc, '', 0, ['aws', 'ec2', 'describe-things'])
    expect(text).toContain('200 items (showing first 3)')
  })
})
