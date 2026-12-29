/** A Scala package clause with a body (`package a.b { ... }`) wraps the declarations inside it without opening a type, so the classes, objects and members in it are listed. Provenance, FORMAT-DERIVED: Scala Language Specification 2.13, section 9.2 Packagings, `package qualId [nl] '{' TopStatSeq '}'` (https://www.scala-lang.org/files/archive/spec/2.13/09-top-level-definitions.html, read through a web search). The sources are written for this test and the ranges are counted by hand from the lines. */
import { describe, expect, it } from 'vitest'

import { ADAPTER_EXTRACTORS } from '../src/languages/registry.js'
import { extractScala } from '../src/languages/scala.js'

function spans(src: string): string[] {
  return ADAPTER_EXTRACTORS.scala(src, 'a.scala').map((s) => `${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('Scala package clause with a body', () => {
  it('lists the types and members inside one braced package', () => {
    const src = [
      'package com.acme {',
      '  class Widget(val id: Int) {',
      '    def area: Int = {',
      '      id * 2',
      '    }',
      '  }',
      '  object Widget {',
      '    def make(): Widget = new Widget(1)',
      '  }',
      '}',
    ].join('\n')
    expect(spans(src)).toEqual(['Widget:2-6', 'area:3-5', 'Widget:7-9', 'make:8-8'])
  })

  it('lists declarations in nested packages and after an inner one closes', () => {
    const src = [
      'package com.acme {',
      '  package inner {',
      '    class Hidden {',
      '      def go(): Unit = {',
      '        println("x")',
      '      }',
      '    }',
      '  }',
      '  object After {',
      '    def run(): Unit = println("y")',
      '  }',
      '}',
      'object Outside {',
      '  def z(): Int = 1',
      '}',
    ].join('\n')
    expect(spans(src)).toEqual(['Hidden:3-7', 'go:4-6', 'After:9-11', 'run:10-10', 'Outside:13-15', 'z:14-14'])
  })

  it('keeps a package clause without a body and a local def inside a method out of the list', () => {
    const src = ['package com.acme', '', 'class A {', '  def f(): Int = {', '    def local(): Int = 2', '    local()', '  }', '}'].join('\n')
    expect(spans(src)).toEqual(['A:3-8', 'f:4-7'])
  })

  it('does not treat a package object as a transparent wrapper', () => {
    const src = ['package object util {', '  def slug(s: String): String = s', '}', 'class After'].join('\n')
    const names = extractScala(src, 'a.scala').symbols.map((s) => s.name)
    expect(names).toContain('util')
    expect(names).toContain('slug')
    expect(names).toContain('After')
  })
})
