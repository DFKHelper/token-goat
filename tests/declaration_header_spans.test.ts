import { describe, it, expect } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

// A declaration with no body whose parentheses wrap over lines used to keep only its first line, so `read "file::symbol"` returned half a header. Each row is driven through the real extractor and pins the span of the wrapped declaration AND the declaration right behind it, which must not be swallowed. Provenance: HAND-DERIVED from each language's declaration grammar (Kotlin primary constructors, C# positional records and interface members, Swift protocol requirements, PHP abstract methods, Dart abstract members, Scala abstract defs); no captured output.
const spanOf = (symbols: readonly { name: string; lineStart: number; lineEnd: number }[], name: string): [number, number] => {
  const hit = symbols.find((s) => s.name === name)
  if (hit === undefined) throw new Error(`no symbol ${name} in ${symbols.map((s) => s.name).join(',')}`)
  return [hit.lineStart, hit.lineEnd]
}

describe('a bodiless declaration keeps its whole wrapped header', () => {
  it('Kotlin: a data class with one property per line, and a base-type list after the parenthesis', async () => {
    const content = [
      'data class Point(',
      '    val x: Int,',
      '    val y: Int,',
      ')',
      'class Next(val a: Int)',
      'class Sub(',
      '    val q: Int,',
      ') : Base(q)',
      'class After(val z: Int)',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('p.kt', content)
    expect(spanOf(symbols, 'Point')).toEqual([1, 4])
    expect(spanOf(symbols, 'Next')).toEqual([5, 5])
    expect(spanOf(symbols, 'Sub')).toEqual([6, 8])
    expect(spanOf(symbols, 'After')).toEqual([9, 9])
  })

  it('Kotlin: an interface method with wrapped parameters and a return type', async () => {
    const content = [
      'interface Repo {',
      '    fun find(',
      '        id: Int,',
      '        name: String,',
      '    ): String',
      '    fun other(): Int',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('r.kt', content)
    expect(spanOf(symbols, 'find')).toEqual([2, 5])
    expect(spanOf(symbols, 'other')).toEqual([6, 6])
  })

  it('C#: an interface method and an abstract method with wrapped parameters', async () => {
    const content = [
      'interface IRepo',
      '{',
      '    string Find(',
      '        int id,',
      '        string name);',
      '    int Other();',
      '}',
      'abstract class B',
      '{',
      '    protected abstract Task<string> Load(',
      '        int id,',
      '        string name',
      '    );',
      '    public int Next() { return 1; }',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('r.cs', content)
    expect(spanOf(symbols, 'Find')).toEqual([3, 5])
    expect(spanOf(symbols, 'Other')).toEqual([6, 6])
    expect(spanOf(symbols, 'Load')).toEqual([10, 13])
    expect(spanOf(symbols, 'Next')).toEqual([14, 14])
  })

  it('C#: a positional record whose parameters wrap', async () => {
    const content = [
      'public record Person(',
      '    string Name,',
      '    int Age);',
      'public record Other(int X);',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('p.cs', content)
    expect(spanOf(symbols, 'Person')).toEqual([1, 3])
    expect(spanOf(symbols, 'Other')).toEqual([4, 4])
  })

  it('Swift: a protocol requirement with wrapped parameters and a return type', async () => {
    const content = [
      'protocol Repo {',
      '    func find(',
      '        id: Int,',
      '        name: String',
      '    ) -> String',
      '    func other() -> Int',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('r.swift', content)
    expect(spanOf(symbols, 'find')).toEqual([2, 5])
    expect(spanOf(symbols, 'other')).toEqual([6, 6])
  })

  it('PHP: an abstract and an interface method with wrapped parameters', async () => {
    const content = [
      '<?php',
      'abstract class Repo {',
      '    abstract public function find(',
      '        int $id,',
      '        string $name',
      '    ): string;',
      '    abstract public function other(): int;',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('r.php', content)
    expect(spanOf(symbols, 'find')).toEqual([3, 6])
    expect(spanOf(symbols, 'other')).toEqual([7, 7])
  })

  it('Dart: an abstract method with wrapped parameters', async () => {
    const content = [
      'abstract class Repo {',
      '  String find(',
      '    int id,',
      '    String name,',
      '  );',
      '  int other();',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('r.dart', content)
    expect(spanOf(symbols, 'find')).toEqual([2, 5])
    expect(spanOf(symbols, 'other')).toEqual([6, 6])
  })

  it('Scala: an abstract def with wrapped parameters and a return type', async () => {
    const content = [
      'trait Repo {',
      '  def find(',
      '    id: Int,',
      '    name: String',
      '  ): String',
      '  def other: Int',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('r.scala', content)
    expect(spanOf(symbols, 'find')).toEqual([2, 5])
    expect(spanOf(symbols, 'other')).toEqual([6, 6])
  })

  // The control: a one-line declaration followed by a call that wraps on a later line is not a header, so its span stays at one line.
  it('Scala: a val followed by a wrapped call keeps its one line', async () => {
    const content = [
      'object Cfg {',
      '  val limit = 5',
      '  println(',
      '    limit,',
      '  )',
      '  val other = 6',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('v.scala', content)
    expect(spanOf(symbols, 'limit')).toEqual([2, 2])
    expect(spanOf(symbols, 'other')).toEqual([6, 6])
  })
})

describe('an ABL method prototype closes at the end of its statement', () => {
  it('closes a wrapped prototype and leaves the next method alone', async () => {
    const content = [
      'CLASS Foo:',
      '  METHOD PUBLIC CHARACTER Find(',
      '    INPUT id AS INTEGER,',
      '    INPUT nm AS CHARACTER).',
      '  METHOD PUBLIC INTEGER Other():',
      '    RETURN 1.',
      '  END METHOD.',
      'END CLASS.',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('foo.cls', content)
    expect(spanOf(symbols, 'Find')).toEqual([2, 4])
    expect(spanOf(symbols, 'Other')).toEqual([5, 7])
  })
})
