import { describe, expect, it } from 'vitest'

import { withoutBlockComments } from '../src/dead_body_check.js'

// HAND-DERIVED: the lazy pattern the pass replaces, `open[\s\S]*?close` swapped for one space plus the match's own line breaks, is the reference every row compares against.
const reference = (text: string, open: string, close: string): string => {
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(`${esc(open)}[\\s\\S]*?${esc(close)}`, 'g'), (m) => ` ${m.replace(/[^\n]/g, '')}`)
}

const samples: Array<[string, string]> = [
  ['plain', 'a /* b */ c'],
  ['two blocks', 'x /* one */ y /* two\nlines */ z'],
  ['unclosed', 'x /* never closed\nmore'],
  ['closed then unclosed', '/* a */ b /* c'],
  ['opener inside the closer overlap', 'a /*/ b */ c'],
  ['adjacent', '/**//**/x'],
  ['no comment', 'just text\nand more'],
  ['empty', ''],
]

describe('block comment stripping in one forward pass', () => {
  it.each(samples)('matches the lazy pattern on %s', (_name, text) => {
    expect(withoutBlockComments(text, '/*', '*/')).toBe(reference(text, '/*', '*/'))
  })

  it('matches the lazy pattern for a closer that is not the C one', () => {
    const text = '<!-- a --> b <!-- c\n d --> e <!-- f'
    expect(withoutBlockComments(text, '<!--', '-->')).toBe(reference(text, '<!--', '-->'))
  })

  it('leaves a long run of unclosed openers as written', () => {
    const text = '/* x\n'.repeat(20_000)
    expect(withoutBlockComments(text, '/*', '*/')).toBe(text)
  })
})
