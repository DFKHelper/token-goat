// Fixtures: HAND-DERIVED from the CommonJS convention that `module.exports = { name: value }` exports `name` exactly as `exports.name = value` does (Node.js modules documentation, "module.exports").
import { describe, expect, it } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

const rows = async (file: string, src: string): Promise<string[]> =>
  (await parseFixture(file, src)).symbols.map((s) => `${s.kind} ${s.name}@${s.lineStart}-${s.lineEnd} parent=${s.parent}`)

// Function-valued properties are already listed as methods by the object-literal path, so only the class-valued ones were missing; these cases also pin that none is listed twice.
describe('module.exports assigned an object literal', () => {
  for (const ext of ['js', 'ts']) {
    it(`lists each function-valued or class-valued property once in a .${ext} file`, async () => {
      const src = [
        'function one() {}', // 1
        'module.exports = {', // 2
        '  one,', // 3
        '  two: function () {},', // 4
        '  three() {', // 5
        '    return 3', // 6
        '  },', // 7
        '  four: () => 1,', // 8
        '  port: 80,', // 9
        '  Five: class {},', // 10
        '  async six() {},', // 11
        '  seven: someCall(),', // 12
        '  Eight: class Inner {', // 13
        '    run() {}', // 14
        '  },', // 15
        '}', // 16
        '',
      ].join('\n')
      const got = await rows(`mod.${ext}`, src)
      expect(got).toContain('class Five@10-10 parent=')
      expect(got).toContain('class Eight@13-15 parent=')
      expect(got.filter((r) => /^\w+ (two|three|four|six)@/.test(r))).toEqual(['method two@4-4 parent=', 'method three@5-7 parent=', 'method four@8-8 parent=', 'method six@11-11 parent='])
      expect(got.filter((r) => /^\w+ (one|port|seven)@/.test(r))).toEqual(['function one@1-1 parent='])
    })
  }

  it('lists no class for an object that is not module.exports, a nested object or a function-scope assignment', async () => {
    const src = [
      'const holder = { Local: class {} }', // 1
      'module.exports.sub = { Sub: class {} }', // 2
      'function wrap() {', // 3
      '  module.exports = { Inner: class {} }', // 4
      '}', // 5
      'module.exports = { nested: { Deep: class {} } }', // 6
      '',
    ].join('\n')
    const got = await rows('o.js', src)
    expect(got.filter((r) => r.startsWith('class '))).toEqual([])
  })

  it('lists a class-valued property of an object that is indented, in CRLF text and with a quoted key', async () => {
    const src = ['module.exports = {\r\n', "  'Quoted': class {},\r\n", '  plain: () => 1,\r\n', '}\r\n'].join('')
    const got = await rows('c.js', src)
    expect(got).toContain('class Quoted@2-2 parent=')
    expect(got).toContain('method plain@3-3 parent=')
  })
})
