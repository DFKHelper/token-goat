// Fixtures: HAND-DERIVED from the PHP grammar (a property declaration may list several comma-separated variables, https://www.php.net/manual/en/language.oop5.properties.php).
import { describe, expect, it } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

const rows = async (src: string): Promise<string[]> =>
  (await parseFixture('A.php', src)).symbols.map((s) => `${s.kind} ${s.name}@${s.lineStart}-${s.lineEnd} parent=${s.parent}`)

describe('PHP properties declared together', () => {
  it('lists every variable of a one-line class, each with that line as its span', async () => {
    expect(await rows('<?php\nclass A { public $a, $b; }\n')).toEqual(['class A@2-2 parent=', 'var a@2-2 parent=A', 'var b@2-2 parent=A'])
  })

  it('lists them once each when another property follows on the same line', async () => {
    expect(await rows('<?php\nclass A { public $a, $b; public $c; }\n')).toEqual(['class A@2-2 parent=', 'var a@2-2 parent=A', 'var b@2-2 parent=A', 'var c@2-2 parent=A'])
  })

  it('keeps the multi-line form, in CRLF text and indented', async () => {
    const got = await rows('<?php\r\nclass A\r\n{\r\n    public $a, $b;\r\n}\r\n')
    expect(got.filter((r) => r.startsWith('var '))).toEqual(['var a@4-4 parent=A', 'var b@4-4 parent=A'])
  })
})
