import { describe, expect, it } from 'vitest'
import { ADAPTER_EXTRACTORS } from '../src/languages/registry.js'

// Fixtures are HAND-DERIVED: an annotation's arguments may hold a call with its own parentheses, as `@deprecated(since("1.0"))` does in Scala and `@JvmName(getName("a"))` does in Kotlin. Line numbers are counted by hand (1-based).

function spans(lang: 'scala' | 'kotlin', content: string, file: string): Record<string, string> {
  const symbols = ADAPTER_EXTRACTORS[lang](content, file).filter((s) => s.kind !== 'import')
  return Object.fromEntries(symbols.map((s) => [s.name, `${s.lineStart}-${s.lineEnd}`]))
}

describe('annotations whose arguments contain nested parentheses', () => {
  it('indexes a Scala def after an annotation with a nested call in its argument', () => {
    const content = [
      'object App {', // 1
      '  @deprecated(since("1.0")) def x(): Int = 1', // 2
      '}', // 3
    ].join('\n')
    expect(spans('scala', content, 'App.scala')).toMatchObject({ App: '1-3', x: '2-2' })
  })

  it('indexes a Kotlin fun after an annotation with a nested call in its argument', () => {
    const content = [
      'class App {', // 1
      '  @JvmName(getName("a")) fun x(): Int = 1', // 2
      '}', // 3
    ].join('\n')
    expect(spans('kotlin', content, 'App.kt')).toMatchObject({ App: '1-3', x: '2-2' })
  })
})
