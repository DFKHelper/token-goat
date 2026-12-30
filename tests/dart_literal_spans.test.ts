import { describe, it, expect } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

// Dart string forms the three span walks (arrow body, header brace search, brace match) must read alike. Provenance: FORMAT-DERIVED from the Dart language specification, section "Strings" (dart.dev/guides/language/specifications/DartLangSpec-v2.10.pdf and dart.dev/language/built-in-types#strings): a raw string `r'...'` takes no escapes, and a triple-quoted string runs across lines to its closer.
async function spans(content: string): Promise<Record<string, [number, number]>> {
  const { symbols } = await parseFixture('t.dart', content)
  const out: Record<string, [number, number]> = {}
  for (const s of symbols) out[s.name] = [s.lineStart, s.lineEnd]
  return out
}

describe('Dart literals in a member header or arrow body', () => {
  it('an arrow body holding a triple-quoted string with a semicolon keeps every line of the string', async () => {
    const got = await spans(["class A {", "  String a() => '''x; y", "  z''';", "  int b() => 1;", "}", ""].join('\n'))
    expect(got.a).toEqual([2, 3])
    expect(got.b).toEqual([4, 4])
  })

  it('an arrow body holding a raw string that ends in a backslash ends on its own line', async () => {
    const got = await spans(["class A {", "  String a() => r'" + String.fromCharCode(92) + "';", "  int b() => 1;", "}", ""].join('\n'))
    expect(got.a).toEqual([2, 2])
    expect(got.b).toEqual([3, 3])
  })

  it('an arrow body with a raw string holding a brace is not cut at the brace', async () => {
    const got = await spans(["class A {", "  String a() => r'{' +", "      'x';", "  int b() => 1;", "}", ""].join('\n'))
    expect(got.a).toEqual([2, 3])
    expect(got.b).toEqual([4, 4])
  })

  it('a default value holding a raw string that ends in a backslash does not hide the body brace', async () => {
    const bs = String.fromCharCode(92)
    const got = await spans(["class A {", "  void a({String s = r'" + bs + "'}) {", "    run();", "  }", "  void b() {", "  }", "}", ""].join('\n'))
    expect(got.a).toEqual([2, 4])
    expect(got.b).toEqual([5, 6])
  })

  it('a default value holding a triple-quoted string with a brace does not hide the body brace', async () => {
    const got = await spans(["class A {", "  void a({String s = '''{'''}) {", "    run();", "  }", "  void b() {", "  }", "}", ""].join('\n'))
    expect(got.a).toEqual([2, 4])
    expect(got.b).toEqual([5, 6])
  })
})
