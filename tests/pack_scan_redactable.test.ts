// Provenance: HAND-DERIVED. Every value is made up; the lines are written from the brief's cases.
import { describe, expect, it } from 'vitest'
import { scanSecrets } from '../src/pack.js'

const file = (name: string, content: string) => ({ path: name, rel_path: name, content, lines: 1, tokens: 1 })

describe('scanSecrets reports what redactSecrets would mask', () => {
  it('reports an unquoted password assignment', () => {
    const hits = scanSecrets([file('a.env', 'password=' + 'hunter2' + 'abc')])
    expect(hits.map((h) => [h.line, h.snippet])).toEqual([[1, 'password=hunter2abc']])
  })

  it('reports a typed declaration with a literal and a Bearer credential', () => {
    const hits = scanSecrets([
      file('a.ts', 'const ok = 1\nconst token: string = ' + 'correcthorse' + '9x'),
      file('b.yml', 'token: Bearer ' + 'abcdef' + '123456'),
    ])
    expect(hits.map((h) => [h.rel_path, h.line])).toEqual([['a.ts', 2], ['b.yml', 1]])
  })

  it('keeps its own kind and reports a line once', () => {
    const hits = scanSecrets([file('c.py', 'api_key = ' + 'abc123DEF456ghi' + '789JKL012')])
    expect(hits.map((h) => h.kind)).toEqual(['Generic API key'])
  })

  it('reports nothing for a source call or a bare type', () => {
    const hits = scanSecrets([file('d.ts', 'const token: string = lexer.next()\nlet token: Token\n')])
    expect(hits).toEqual([])
  })
})
