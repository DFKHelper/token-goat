/** A Ruby heredoc ends at a line holding only its tag, not at a line that starts with the tag word. */
import { describe, expect, it } from 'vitest'

import { stripComments } from '../src/pack.js'

// PROVENANCE: FORMAT-DERIVED. Ruby's heredoc rule (docs.ruby-lang.org syntax/literals.rdoc, "Here Documents"): the terminator is a line of the identifier alone, indented only for <<- and <<~.
describe('stripComments and Ruby heredoc terminators', () => {
  it('a body line that starts with the tag word does not end the heredoc', () => {
    const input = 'text = <<~EOS\n  EOS_NOTE is kept\n  # not a comment\nEOS\nputs 1 # real\n'
    expect(stripComments(input, 'a.rb')).toBe('text = <<~EOS\n  EOS_NOTE is kept\n  # not a comment\nEOS\nputs 1\n')
  })

  it('a body line holding the tag word and more text does not end it', () => {
    const input = 'x = <<EOS\nEOS then text\n# kept\nEOS\ny = 1 # c\n'
    expect(stripComments(input, 'a.rb')).toBe('x = <<EOS\nEOS then text\n# kept\nEOS\ny = 1\n')
  })

  it('an indented terminator with a CRLF ending still ends it', () => {
    const input = 'x = <<~EOS\r\n  # kept\r\n  EOS\r\ny = 1 # c\r\n'
    expect(stripComments(input, 'a.rb')).toBe('x = <<~EOS\r\n  # kept\r\n  EOS\r\ny = 1\r\n')
  })
})
