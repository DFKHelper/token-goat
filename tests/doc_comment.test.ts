import { describe, expect, it } from 'vitest'

import { precedingDocComment } from '../src/doc_comment.js'

describe('precedingDocComment', () => {
  // HAND-DERIVED: Visual Basic XML doc comments are `'''` lines directly above the declaration (https://learn.microsoft.com/en-us/dotnet/visual-basic/programming-guide/program-structure/documenting-your-code-with-xml); expectations read off these literals.
  describe("'vb' style", () => {
    it("reads a contiguous run of ''' lines and strips the markers", () => {
      expect(precedingDocComment(["''' <summary>Adds.</summary>", "''' <param name=\"a\">first</param>", 'Sub F()'], 3, 'vb')).toBe('<summary>Adds.</summary>\n<param name="a">first</param>')
    })

    it("ignores a plain ' comment, a // comment, and a doc block separated by a blank line", () => {
      expect(precedingDocComment(["' just a note", 'Sub F()'], 2, 'vb')).toBe('')
      expect(precedingDocComment(['// not vb', 'Sub F()'], 2, 'vb')).toBe('')
      expect(precedingDocComment(["''' detached", '', 'Sub F()'], 3, 'vb')).toBe('')
    })

    it("stops at the first line that is not '''", () => {
      expect(precedingDocComment(["''' old", 'End Sub', "''' <summary>New.</summary>", 'Sub G()'], 4, 'vb')).toBe('<summary>New.</summary>')
    })
  })

  describe("'c' style block comments", () => {
    it('reads a multi-line block comment directly above the symbol', () => {
      const lines = ['/**', ' * Does the thing.', ' * @param x the thing', ' */', 'function f() {}']
      expect(precedingDocComment(lines, 5, 'c')).toBe('Does the thing.\n@param x the thing')
    })

    it('reads a single-line block comment directly above the symbol', () => {
      const lines = ['/* Does the thing. */', 'function f() {}']
      expect(precedingDocComment(lines, 2, 'c')).toBe('Does the thing.')
    })

    it('does not swallow source lines between an earlier block comment and a trailing one', () => {
      // The line above the symbol ends with `*/` because it carries a trailing comment, not because it closes a doc block: everything between it and the file's license header is code.
      const lines = [
        '/* Copyright 2026 Example Corp.',
        '   All rights reserved. */',
        'static const char *SECRET = "hunter2";',
        'int cached = compute(); /* cached */',
        'int my_function(void) {',
      ]
      expect(precedingDocComment(lines, 5, 'c')).toBe('')
    })

    it('does not reach past a closed block comment to an earlier one', () => {
      const lines = ['/* first block */', 'int x;', '/* second block */', 'int y;', '/* third */', 'void g() {}']
      expect(precedingDocComment(lines, 6, 'c')).toBe('third')
    })

    it('returns nothing when the closing marker has no opener above it', () => {
      const lines = ['int x = 1; */', 'void g() {}']
      expect(precedingDocComment(lines, 2, 'c')).toBe('')
    })

    it('tolerates trailing whitespace after the closing marker', () => {
      const lines = ['/* Does the thing. */  ', 'function f() {}']
      expect(precedingDocComment(lines, 2, 'c')).toBe('Does the thing.')
    })
  })

  describe("'c' style line comments", () => {
    it('collects a contiguous run of // comments, including /// and //!', () => {
      const lines = ['int x;', '/// Line one.', '//! Line two.', '// Line three.', 'fn f() {}']
      expect(precedingDocComment(lines, 5, 'c')).toBe('Line one.\nLine two.\nLine three.')
    })

    it('stops at the first non-comment line above', () => {
      const lines = ['// not mine', 'int x;', '// mine', 'void g() {}']
      expect(precedingDocComment(lines, 4, 'c')).toBe('mine')
    })
  })

  describe("'hash' style", () => {
    it('collects a contiguous run of # comments', () => {
      const lines = ['x = 1', '# Line one.', '# Line two.', 'def f():']
      expect(precedingDocComment(lines, 4, 'hash')).toBe('Line one.\nLine two.')
    })

    it('returns nothing when the line above is not a comment', () => {
      const lines = ['# far above', 'x = 1', 'def f():']
      expect(precedingDocComment(lines, 3, 'hash')).toBe('')
    })
  })

  describe('bounds', () => {
    it('returns nothing for the first line of a file', () => {
      expect(precedingDocComment(['function f() {}'], 1, 'c')).toBe('')
    })

    it('returns nothing for a line past the end of the array', () => {
      expect(precedingDocComment(['// doc'], 99, 'c')).toBe('')
    })
  })

  describe('bounded line reads', () => {
    // HAND-DERIVED: a synthetic file of code lines that each end in a trailing block comment, so each line looks like a doc block's closer. Reads are counted through a Proxy, so the bound is a property of the walk, not of its output.
    const readsFor = (n: number): number => {
      const body = Array.from({ length: n }, () => 'int a = 1; /* c */')
      let reads = 0
      const lines = new Proxy(body, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads++
          return Reflect.get(target, key, receiver)
        },
      })
      expect(precedingDocComment(lines, n + 1, 'c')).toBe('')
      return reads
    }

    it('stops at the previous line closing a block comment, at two file sizes', () => {
      expect(readsFor(200)).toBeLessThanOrEqual(10)
      expect(readsFor(2000)).toBeLessThanOrEqual(10)
    })
  })
})
