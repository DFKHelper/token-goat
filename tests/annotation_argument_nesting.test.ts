import { describe, expect, it } from 'vitest'
import { parseSymbolsAsIndexed } from '../src/parser.js'

// Fixtures are HAND-DERIVED from each language's annotation grammar: an annotation argument may nest parentheses and hold a string that contains parentheses (Scala and Kotlin spell the string with double quotes, `"..."` or `"""..."""`, Groovy and Swift in the same way). Each row is written by hand from that rule, not read off what the extractor printed. Line numbers are not asserted here.

type Lang = 'scala' | 'kotlin' | 'java' | 'csharp' | 'groovy' | 'swift'

// The indexing path itself, so a tree-sitter language (Java) and a regex adapter are judged the same way.
function names(lang: Lang, content: string, file: string): Set<string> {
  return new Set(
    parseSymbolsAsIndexed(content, file, lang)
      .filter((s) => s.kind !== 'import')
      .map((s) => s.name),
  )
}

// Each row: a declaration whose leading annotation nests parentheses, or holds a string with parentheses, on the declaration's line.
const SAME_LINE: [Lang, string, string, string][] = [
  ['scala', 'App.scala', 'object App {\n  @A(b(c(1))) def f(): Int = 1\n}', 'f'],
  ['scala', 'App.scala', "object App {\n  @PreAuthorize(\"hasAnyRole(@x.y('a'))\") def f(): Int = 1\n}", 'f'],
  ['scala', 'App.scala', 'object App {\n  @A(b(c("x)y"))) def f(): Int = 1\n}', 'f'],
  ['scala', 'App.scala', 'object App {\n  @A("a\\"(b") def f(): Int = 1\n}', 'f'],
  ['scala', 'App.scala', 'object App {\n  @A("""a(b""") def f(): Int = 1\n}', 'f'],
  ['scala', 'App.scala', 'object App {\n  @A("") def f(): Int = 1\n}', 'f'],
  ['scala', 'App.scala', 'object App {\n  @A("""it\'s (x)""") def f(): Int = 1\n}', 'f'],
  ['kotlin', 'App.kt', '@A("""it\'s (x)""") fun g(): Int = 1', 'g'],
  ['kotlin', 'App.kt', '@A(b(c(1))) fun g(): Int = 1', 'g'],
  ['kotlin', 'App.kt', `@A(c = '"') fun foo(): Int = 1`, 'foo'],
  ['kotlin', 'App.kt', `@A(c = '\\"') fun foo2(): Int = 1`, 'foo2'],
  ['kotlin', 'App.kt', `@A(c = '(') fun foo3(): Int = 1`, 'foo3'],
  ['kotlin', 'App.kt', `@A(c = ')') fun foo4(): Int = 1`, 'foo4'],
  ['scala', 'App.scala', `object App {\n  @A(c = '"') def f2(): Int = 1\n}`, 'f2'],
  ['scala', 'App.scala', `object App {\n  @A(c = ')') def f3(): Int = 1\n}`, 'f3'],
  ['kotlin', 'App.kt', "@A(\"hasAnyRole(@x.y('a'))\") fun h(): Int = 1", 'h'],
  ['kotlin', 'App.kt', 'class K {\n    @A(b(c("x)y"))) fun f(): Int = 1\n}', 'f'],
  ['java', 'K.java', 'class K {\n  @A(b(c(1))) public void f() {\n  }\n}', 'f'],
  ['csharp', 'K.cs', 'class K {\n  [A(b(c(1)))] public void F() {\n  }\n}', 'F'],
  ['groovy', 'K.groovy', 'class K {\n  @A(b(c("x)y"))) def f() {\n  }\n}', 'f'],
  ['groovy', 'K.groovy', 'class K {\n  @A("(") def f() {\n  }\n}', 'f'],
  ['csharp', 'K.cs', 'class K {\n  [A("x)y")] public void F() {\n  }\n}', 'F'],
  ['swift', 'K.swift', 'class K {\n  @A(b(c(1))) func f() {\n  }\n}', 'f'],
  ['swift', 'K.swift', 'class K {\n  @A(b(c("x)y"))) func f() {\n  }\n}', 'f'],
]

// The same annotation written alone on the line above the declaration it annotates.
const LINE_BEFORE: [Lang, string, string, string][] = [
  ['scala', 'App.scala', 'object App {\n  @A(b(c(1)))\n  def f(): Int = 1\n}', 'f'],
  ['scala', 'App.scala', 'object App {\n  @A("x(y)z")\n  def f(): Int = 1\n}', 'f'],
  ['kotlin', 'App.kt', '@A(b(c(1)))\nfun g(): Int = 1', 'g'],
  ['kotlin', 'App.kt', '@A(b(c("x)y")))\nfun g(): Int = 1', 'g'],
  ['java', 'K.java', 'class K {\n  @A(b(c(1)))\n  public void f() {\n  }\n}', 'f'],
  ['swift', 'K.swift', 'class K {\n  @A(b(c(1)))\n  func f() {\n  }\n}', 'f'],
  ['groovy', 'K.groovy', 'class K {\n  @A(b(c(1)))\n  def f() {\n  }\n}', 'f'],
  ['csharp', 'K.cs', 'class K {\n  [A(b(c(1)))]\n  public void F() {\n  }\n}', 'F'],
]

describe('an annotation argument with nested parentheses or a parenthesis in a string keeps its declaration', () => {
  for (const [lang, file, content, name] of [...SAME_LINE, ...LINE_BEFORE]) {
    it(`${lang} indexes ${name} in ${JSON.stringify(content)}`, () => {
      expect(names(lang, content, file)).toContain(name)
    })
  }
})

describe('an annotation argument that never closes does not swallow the next declaration', () => {
  it('still indexes a Scala def after an unclosed annotation', () => {
    expect(names('scala', 'object App {\n  @A(b(c(1)\n  def f(): Int = 1\n}', 'App.scala')).toContain('f')
  })

  it('still indexes a Kotlin fun after an unclosed annotation', () => {
    expect(names('kotlin', '@A(b(c(1)\nfun g(): Int = 1', 'App.kt')).toContain('g')
  })
})
