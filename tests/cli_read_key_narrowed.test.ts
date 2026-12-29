import { describe, expect, it } from 'vitest'

import { cliReadKey, extractTgSurgicalRead } from '../src/bash_extractors.js'

// Provenance: HAND-DERIVED. The commands are the forms named in the report of the defect (a filtered query booked as the plain one); the booking key is what both hooks_bash.ts and hooks_bash_post.ts compute from the extractor's output, so the key is judged here at that seam.
function keyOf(cmd: string): string {
  const read = extractTgSurgicalRead(cmd, 'C:/proj')
  if (read === null) throw new Error('not a surgical read: ' + cmd)
  return cliReadKey(read.sub, read.spec, cmd, read.filePath, 'C:/proj')
}

const PLAIN_READ = 'token-goat read "src/a.ts::foo"'
const PLAIN_SECTION = 'token-goat section "docs/a.md::Usage"'

describe('a filtered surgical read never books the plain query', () => {
  it.each([
    [PLAIN_READ, PLAIN_READ + ' --grep bar'],
    [PLAIN_READ, PLAIN_READ + ' --max-lines 5'],
    [PLAIN_READ, PLAIN_READ + ' | head -5'],
    [PLAIN_SECTION, PLAIN_SECTION + ' --grep needle'],
  ])('%s is not the same key as %s', (plain, filtered) => {
    expect(keyOf(filtered)).not.toBe(keyOf(plain))
  })

  it('keeps the same plain query on one key, so a true repeat still notes', () => {
    expect(keyOf(PLAIN_READ)).toBe(keyOf(PLAIN_READ))
    expect(keyOf(PLAIN_SECTION)).toBe(keyOf(PLAIN_SECTION))
  })

  it('keeps a signature-only run on its own key, apart from the plain one', () => {
    expect(keyOf(PLAIN_READ + ' --sig')).not.toBe(keyOf(PLAIN_READ))
  })

  it('does not take a pipe inside a quoted spec for a shell operator', () => {
    const quoted = 'token-goat read "src/a.ts::foo|bar"'
    expect(keyOf(quoted)).toBe(keyOf(quoted))
    expect(keyOf(quoted)).not.toContain('cut')
  })
})
