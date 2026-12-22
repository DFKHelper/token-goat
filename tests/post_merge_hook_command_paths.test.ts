// Provenance: HAND-DERIVED. Each hook command is written out by hand as a quoted interpreter followed by quoted script operands; the expected paths are the operands that name token-goat.
import { describe, expect, it } from 'vitest'

import { hookCommandPaths } from '../scripts/post-merge.mjs'

describe('hookCommandPaths', () => {
  it('keeps a token-goat operand whose file name is an interpreter name', () => {
    expect(hookCommandPaths('"/usr/bin/node" "/opt/token-goat/bin/node" hook pre_tool_use')).toEqual(['/opt/token-goat/bin/node'])
  })

  it('drops the leading interpreter and keeps the token-goat script after it', () => {
    expect(hookCommandPaths('"/usr/bin/node" "/opt/token-goat/dist/token-goat.mjs" hook')).toEqual(['/opt/token-goat/dist/token-goat.mjs'])
  })
})
