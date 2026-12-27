import { describe, expect, it } from 'vitest'

import { extractInterfaces } from '../scripts/extract_harness_schema.mjs'

/** Field forms of a hook input interface in a declaration file (scripts/extract_harness_schema.mjs). The sample is HAND-DERIVED from the TypeScript grammar, not captured from a harness build. */
const SAMPLE = [
  'export interface SampleHookInput extends BaseHookInput {',
  '  plain: string;',
  '  readonly flag?: boolean;',
  "  mode: 'a' |",
  "    'b';",
  '  nested: {',
  '    inner: string;',
  '  };',
  '  later:',
  '    number;',
  '  tail: string;',
  '}',
  '',
].join('\n')

describe('extractInterfaces', () => {
  it('keeps a field whose type spans several lines, and every field after it', () => {
    const { SampleHookInput } = extractInterfaces(SAMPLE)
    expect(SampleHookInput.extends).toEqual(['BaseHookInput'])
    expect(SampleHookInput.fields).toEqual({
      plain: { type: 'string', optional: false },
      flag: { type: 'boolean', optional: true },
      mode: { type: "'a' | 'b'", optional: false },
      nested: { type: '{ inner: string; }', optional: false },
      later: { type: 'number', optional: false },
      tail: { type: 'string', optional: false },
    })
  })
})
