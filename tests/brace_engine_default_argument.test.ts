import { describe, it, expect } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

// A brace inside a parameter list is a default value, not the body. Provenance: FORMAT-DERIVED from the Groovy language documentation, "Default arguments" and "Closures" (groovy-lang.org/semantics.html), which allow `def f(x = {})`, and from the C++ standard, [dcl.fct.default] and [dcl.init.list], which allow `void f(std::vector<int> v = {})` in the Objective-C++ files the ObjC adapter reads.
async function spans(file: string, content: string): Promise<Record<string, [number, number]>> {
  const { symbols } = await parseFixture(file, content)
  const out: Record<string, [number, number]> = {}
  for (const s of symbols) out[s.name] = [s.lineStart, s.lineEnd]
  return out
}

describe('an empty brace in a default argument is not the body', () => {
  it('Groovy: a closure default keeps the method open to its real body', async () => {
    const got = await spans('a.groovy', ['class A {', '  def f(x = {}) {', '    run()', '  }', '  def g() {', '  }', '}', ''].join('\n'))
    expect(got.f).toEqual([2, 4])
    expect(got.g).toEqual([5, 6])
  })

  it('Groovy: a real empty body still ends the header on its own line', async () => {
    const got = await spans('a.groovy', ['class A {', '  def f(x = 1) {}', '  def g() {', '  }', '}', ''].join('\n'))
    expect(got.f).toEqual([2, 2])
    expect(got.g).toEqual([3, 4])
  })

  it('Objective-C++: a braced default keeps the function open to its real body', async () => {
    const got = await spans('a.mm', ['void f(std::vector<int> v = {}) {', '  run();', '}', 'void g() {', '}', ''].join('\n'))
    expect(got.f).toEqual([1, 3])
    expect(got.g).toEqual([4, 5])
  })

  it('Objective-C++: a real empty body still ends the header on its own line', async () => {
    const got = await spans('a.mm', ['void f(int v) {}', 'void g() {', '}', ''].join('\n'))
    expect(got.f).toEqual([1, 1])
    expect(got.g).toEqual([2, 3])
  })
})
