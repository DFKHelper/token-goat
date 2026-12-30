/** What an extractor still returns past the per-file row cap: the real last line of an outer type, and every import and reference after the cap. Provenance: HAND-DERIVED, each file is generated here from the language's own declaration, import and call syntax; the expected lines are counted from the generator, not read off an extractor. */
import { describe, expect, it } from 'vitest'

import { MAX_SYMBOLS_PER_FILE } from '../src/constants.js'
import { parseSymbolsAsIndexed } from '../src/parser.js'
import { extractCsharp } from '../src/languages/csharp.js'
import { extractDart } from '../src/languages/dart.js'
import { extractKotlin } from '../src/languages/kotlin.js'
import { extractPhp } from '../src/languages/php.js'
import { extractScala } from '../src/languages/scala.js'
import { extractSwift } from '../src/languages/swift.js'

const MEMBERS = MAX_SYMBOLS_PER_FILE + 60

interface Shape {
  readonly language: 'csharp' | 'dart' | 'kotlin' | 'php' | 'scala' | 'swift'
  readonly file: string
  readonly head: readonly string[]
  readonly member: (i: number) => string
  readonly close: string
  readonly lateImport: string
  readonly lateTarget: string
}

const SHAPES: readonly Shape[] = [
  { language: 'csharp', file: 'Big.cs', head: ['public class Big {'], member: (i) => `  public void M${i}() { }`, close: '}', lateImport: 'using Late.Thing;', lateTarget: 'Late.Thing' },
  { language: 'dart', file: 'big.dart', head: ['class Big {'], member: (i) => `  void m${i}() {}`, close: '}', lateImport: "import 'package:late/late.dart';", lateTarget: 'package:late/late.dart' },
  { language: 'kotlin', file: 'Big.kt', head: ['class Big {'], member: (i) => `  fun m${i}() {}`, close: '}', lateImport: 'import late.Thing', lateTarget: 'late.Thing' },
  { language: 'php', file: 'big.php', head: ['<?php', 'class Big {'], member: (i) => `  public function m${i}() {}`, close: '}', lateImport: 'use Late\\Thing;', lateTarget: 'Late\\Thing' },
  { language: 'scala', file: 'Big.scala', head: ['class Big {'], member: (i) => `  def m${i}(): Int = 1`, close: '}', lateImport: 'import late.Thing', lateTarget: 'late.Thing' },
  { language: 'swift', file: 'Big.swift', head: ['class Big {'], member: (i) => `  func m${i}() {}`, close: '}', lateImport: 'import LateModule', lateTarget: 'LateModule' },
]

function build(shape: Shape): { text: string; closeLine: number } {
  const lines = [...shape.head]
  for (let i = 0; i < MEMBERS; i++) lines.push(shape.member(i))
  lines.push(shape.close)
  const closeLine = lines.length
  lines.push(shape.lateImport)
  return { text: lines.join('\n') + '\n', closeLine }
}

const IMPORTERS: Record<Shape['language'], (text: string, file: string) => { imports: Array<{ target: string }> }> = {
  csharp: extractCsharp,
  dart: extractDart,
  kotlin: extractKotlin,
  php: extractPhp,
  scala: extractScala,
  swift: extractSwift,
}

describe('an extractor past the per-file row cap', () => {
  for (const shape of SHAPES) {
    const { text, closeLine } = build(shape)

    it(`${shape.language}: an outer type holding more members than the cap reports its real last line`, () => {
      const big = parseSymbolsAsIndexed(text, `/x/${shape.file}`, shape.language).find((s) => s.name === 'Big')
      expect(big?.lineEnd).toBe(closeLine)
    })

    // The Dart extractor reads no import at all, before or after the cap, so there is none to keep.
    it.skipIf(shape.language === 'dart')(`${shape.language}: an import after the cap is still returned`, () => {
      const targets = IMPORTERS[shape.language](text, `/x/${shape.file}`).imports.map((i) => i.target)
      expect(targets).toContain(shape.lateTarget)
    })

    it(`${shape.language}: the rows stay at the cap`, () => {
      expect(parseSymbolsAsIndexed(text, `/x/${shape.file}`, shape.language).length).toBeLessThanOrEqual(MAX_SYMBOLS_PER_FILE)
    })
  }

  it('csharp: a reference after the cap is still returned, as before the cap was added', () => {
    const lines = ['public class Big {']
    for (let i = 0; i < MEMBERS; i++) lines.push(`  public void M${i}() { }`)
    lines.push('}', 'public class After { public void Z() { Late.Thing(); } }')
    const refs = extractCsharp(lines.join('\n') + '\n', '/x/Big.cs').refs.map((r) => r.name)
    expect(refs).toContain('Thing')
  })
})
