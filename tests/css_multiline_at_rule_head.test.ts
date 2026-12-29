// Fixtures: HAND-DERIVED from the Sass at-rule grammar (an at-rule head runs to its opening brace or semicolon, whatever lines it spans).
import { describe, expect, it } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

const names = async (file: string, src: string): Promise<string[]> => (await parseFixture(file, src)).symbols.map((s) => s.name)

describe('a CSS at-rule head that spans lines', () => {
  it('stores no selector for the tail of a mixin head', async () => {
    const got = await names('m.scss', '@mixin foo($a,\n  $b) {\n  color: red;\n}\n.card {\n  color: blue;\n}\n')
    expect(got).toEqual(['.card'])
  })

  it('stores no selector for the tail of an include call', async () => {
    const got = await names('i.scss', '.card {\n  @include foo($a,\n    $b);\n  color: blue;\n}\n.after {\n  color: red;\n}\n')
    expect(got).toEqual(['.card', '.after'])
  })

  it('still finds a selector nested in a mixin with a one-line head and a media head on one line', async () => {
    const got = await names('n.scss', '@mixin bar($a) {\n  .inner {\n    color: red;\n  }\n}\n@media (min-width: 1px) {\n  .wide {\n    color: red;\n  }\n}\n')
    expect(got).toEqual(['.inner', '.wide'])
  })

  it('keeps a selector after an unclosed head that meets a closing brace', async () => {
    const got = await names('u.scss', '.a {\n  @include broken($x,\n}\n.b {\n  color: red;\n}\n')
    expect(got).toEqual(['.a', '.b'])
  })

  it('finishes a long run of unclosed heads', async () => {
    const got = await names('long.scss', '@include x($a,\n'.repeat(50000) + '.z {\n  color: red;\n}\n')
    expect(Array.isArray(got)).toBe(true)
  })
})
