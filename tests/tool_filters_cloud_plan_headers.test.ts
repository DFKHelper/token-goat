// A long terraform plan keeps every resource header, whatever words follow the address (w197 case 5).

import { describe, expect, it } from 'vitest'

import { TerraformFilter } from '../src/tool_filters/index.js'

// PROVENANCE FORMAT-DERIVED: header wording from hashicorp/terraform v1.9.8 internal/command/jsonformat/plan.go ("is tainted, so must be replaced", "(deposed object ...) will be destroyed"); no plan could be captured without a provider and credentials.
function longPlan(): string {
  const filler = Array.from({ length: 30 }, (_, i) => `      ~ attr_${i} = "old" -> "new"`)
  return [
    'Terraform used the selected providers to generate the following execution plan.',
    '',
    '  # aws_db_instance.prod is tainted, so must be replaced',
    '-/+ resource "aws_db_instance" "prod" {',
    ...filler.slice(0, 10),
    '    }',
    '',
    '  # aws_instance.old (deposed object 1a2b3c4d) will be destroyed',
    '  # (because aws_instance.old is not in configuration)',
    '  - resource "aws_instance" "old" {',
    ...filler.slice(10, 20),
    '    }',
    '',
    '  # aws_s3_bucket.logs will be updated in-place',
    '  ~ resource "aws_s3_bucket" "logs" {',
    ...filler.slice(20),
    '    }',
    '',
    'Plan: 1 to add, 1 to change, 2 to destroy.',
  ].join('\n')
}

describe('terraform plan headers', () => {
  it('keeps a tainted-replace header and a deposed-object destroy in a long plan', () => {
    const out = new TerraformFilter().apply(longPlan(), '', 0, ['terraform', 'plan']).text
    expect(out).toContain('# aws_db_instance.prod is tainted, so must be replaced')
    expect(out).toContain('# aws_instance.old (deposed object 1a2b3c4d) will be destroyed')
    expect(out).toContain('# aws_s3_bucket.logs will be updated in-place')
  })
})
