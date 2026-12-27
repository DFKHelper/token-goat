/** Records, wrapped calls and struct names. Every source is HAND-DERIVED from the language rules (COBOL free-format sentences end in a period, Erlang string escapes, Dart 3 record types, Emacs Lisp cl-defstruct options syntax, Clojure reader discard and character literals), not from the extractors' own matchers. */
import { describe, expect, it } from 'vitest'

import { extractClojure } from '../src/languages/clojure.js'
import { extractCobol } from '../src/languages/cobol.js'
import { extractDart } from '../src/languages/dart.js'
import { extractEmacsLisp } from '../src/languages/emacs_lisp.js'
import { extractErlang } from '../src/languages/erlang.js'

const names = (symbols: readonly { name: string }[]): string[] => symbols.map((s) => s.name)

describe('emacs lisp', () => {
  it('finds a struct whose name is inside a bracket', () => {
    const src = '(cl-defstruct (foo (:constructor foo-create)) a b)\n(cl-defstruct bar x)\n'
    const found = extractEmacsLisp(src, 'a.el').symbols.filter((s) => s.kind === 'struct')
    expect(names(found)).toEqual(['foo', 'bar'])
  })
})

describe('clojure', () => {
  it('a discarded form holding a bracket character literal does not hide the rest of the file', () => {
    const src = '#_(defn older [c] (= c \\())\n(defn kept [] 1)\n(defn later [] 2)\n'
    expect(names(extractClojure(src, 'a.clj').symbols)).toEqual(['kept', 'later'])
  })

  it('a discarded form holding a comment with a bracket does not hide the rest of the file', () => {
    const src = '#_(defn older []\n  ; a stray ) in a comment\n  1)\n(defn kept [] 1)\n'
    expect(names(extractClojure(src, 'a.clj').symbols)).toEqual(['kept'])
  })
})

describe('cobol free format', () => {
  it('a wrapped argument line that ends in a period is not a paragraph', () => {
    const src = ['>>SOURCE FORMAT FREE', 'IDENTIFICATION DIVISION.', 'PROGRAM-ID. DEMO.', 'DATA DIVISION.', 'WORKING-STORAGE SECTION.', '01 WS-A PIC X.', '01 WS-B PIC X.', 'PROCEDURE DIVISION.', 'MAIN-PARA.', '    CALL "SUB" USING WS-A', '        WS-B.', 'NEXT-PARA.', '    STOP RUN.', ''].join('\n')
    const paragraphs = extractCobol(src, 'a.cob').symbols.filter((s) => s.kind === 'paragraph')
    expect(names(paragraphs)).toEqual(['MAIN-PARA', 'NEXT-PARA'])
  })
})

describe('erlang', () => {
  it('a backslash at the end of a line inside a string keeps later line numbers right', () => {
    const src = '-module(m).\nf() -> "a\\\nb", ok.\ng() -> ok.\n'
    const g = extractErlang(src, 'a.erl').symbols.find((s) => s.name === 'g')
    expect(g?.lineStart).toBe(4)
  })
})

describe('dart', () => {
  it('lists a function that returns a record', () => {
    const src = '(int, int) minMax(List<int> xs) {\n  return (1, 2);\n}\n\nclass A {\n  ({int a, String b}) pair() {\n    return (a: 1, b: "x");\n  }\n}\n'
    expect(names(extractDart(src, 'a.dart').symbols)).toEqual(expect.arrayContaining(['minMax', 'pair']))
  })
})
