import { describe, expect, it } from 'vitest'
import { ADAPTER_EXTRACTORS } from '../src/languages/registry.js'

// Fixtures are HAND-DERIVED from the Scala and Kotlin grammars: an annotation may sit before the declaration keyword on the same line, a `{` may follow a name with no space, and a Kotlin receiver may be a star projection or a parenthesised function type. Line numbers are counted by hand (1-based).

function spans(lang: 'scala' | 'kotlin', content: string, file: string): Record<string, string> {
  const symbols = ADAPTER_EXTRACTORS[lang](content, file).filter((s) => s.kind !== 'import')
  return Object.fromEntries(symbols.map((s) => [s.name, `${s.lineStart}-${s.lineEnd}`]))
}

describe('Scala declarations with a leading annotation or a brace after the name', () => {
  it('nearest valid: an unannotated def inside an object is indexed', () => {
    const content = [
      'object App {', // 1
      '  def run(): Unit = {', // 2
      '    println("x")', // 3
      '  }', // 4
      '}', // 5
    ].join('\n')
    expect(spans('scala', content, 'App.scala')).toMatchObject({ App: '1-5', run: '2-4' })
  })

  it('indexes a def preceded by an annotation on the same line', () => {
    const content = [
      'object App {', // 1
      '  @main def run(): Unit = {', // 2
      '    println("x")', // 3
      '  }', // 4
      '  def after(): Int = 1', // 5
      '}', // 6
    ].join('\n')
    expect(spans('scala', content, 'App.scala')).toMatchObject({ App: '1-6', run: '2-4', after: '5-5' })
  })

  it('indexes a def with a bare annotation and an open paren', () => {
    const content = [
      'object Loops {', // 1
      '  @tailrec def loop(n: Int): Int = {', // 2
      '    if (n <= 0) 0 else loop(n - 1)', // 3
      '  }', // 4
      '}', // 5
    ].join('\n')
    expect(spans('scala', content, 'Loops.scala')).toMatchObject({ Loops: '1-5', loop: '2-4' })
  })

  it('indexes a type whose header carries an annotation with arguments', () => {
    const content = [
      '@deprecated("old", "2") object Legacy {', // 1
      '  val v = 1', // 2
      '}', // 3
    ].join('\n')
    expect(spans('scala', content, 'Legacy.scala')).toMatchObject({ Legacy: '1-3' })
  })

  it('nearest valid: an object whose brace is separated by a space', () => {
    const content = [
      'object Main {', // 1
      '  def go(): Unit = {', // 2
      '  }', // 3
      '}', // 4
    ].join('\n')
    expect(spans('scala', content, 'Main.scala')).toMatchObject({ Main: '1-4', go: '2-3' })
  })

  it('indexes an object whose brace follows the name with no space', () => {
    const content = [
      'object Main{', // 1
      '  def go(): Unit = {', // 2
      '  }', // 3
      '}', // 4
    ].join('\n')
    expect(spans('scala', content, 'Main.scala')).toMatchObject({ Main: '1-4', go: '2-3' })
  })

  it('indexes a trait whose brace follows the name with no space', () => {
    const content = [
      'trait Shape{', // 1
      '  def area(): Double', // 2
      '}', // 3
    ].join('\n')
    expect(spans('scala', content, 'Shape.scala')).toMatchObject({ Shape: '1-3' })
  })
})

describe('Kotlin receivers and declarations with a brace after the name', () => {
  it('nearest valid: an extension function on a plain receiver', () => {
    const content = [
      'fun String.reverse(): String {', // 1
      '    return this', // 2
      '}', // 3
    ].join('\n')
    expect(spans('kotlin', content, 'Ext.kt')).toMatchObject({ reverse: '1-3' })
  })

  it('indexes an extension function whose receiver is a star projection', () => {
    const content = [
      'fun KClass<*>.simple(): String {', // 1
      '    return "x"', // 2
      '}', // 3
    ].join('\n')
    expect(spans('kotlin', content, 'Ext.kt')).toMatchObject({ simple: '1-3' })
  })

  it('indexes an extension function whose receiver is a parenthesised function type', () => {
    const content = [
      'fun (() -> Unit).wrap(): Unit {', // 1
      '}', // 2
    ].join('\n')
    expect(spans('kotlin', content, 'Ext.kt')).toMatchObject({ wrap: '1-2' })
  })

  it('keeps the function name when a parameter type holds a qualified dotted name', () => {
    const content = [
      'fun process(items: List<Foo.Bar>): Int {', // 1
      '    return items.size', // 2
      '}', // 3
    ].join('\n')
    const found = spans('kotlin', content, 'Proc.kt')
    expect(found).toMatchObject({ process: '1-3' })
    expect(found).not.toHaveProperty('Bar')
  })

  it('keeps the function name when a parameter default holds a dotted call', () => {
    const content = [
      'fun f(x: Foo.run()): Int {', // 1
      '    return 1', // 2
      '}', // 3
    ].join('\n')
    const found = spans('kotlin', content, 'Proc.kt')
    expect(found).toMatchObject({ f: '1-3' })
    expect(found).not.toHaveProperty('run')
  })

  it('indexes an object whose brace follows the name with no space', () => {
    const content = [
      'object Main{', // 1
      '    fun go(): Unit {', // 2
      '    }', // 3
      '}', // 4
    ].join('\n')
    expect(spans('kotlin', content, 'Main.kt')).toMatchObject({ Main: '1-4', go: '2-3' })
  })

  it('nearest valid: an annotated function inside an object with a space before the brace', () => {
    const content = [
      'object Util {', // 1
      '    @JvmStatic fun make(): Int {', // 2
      '        return 1', // 3
      '    }', // 4
      '}', // 5
    ].join('\n')
    expect(spans('kotlin', content, 'Util.kt')).toMatchObject({ Util: '1-5', make: '2-4' })
  })
})
