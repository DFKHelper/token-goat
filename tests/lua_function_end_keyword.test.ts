// Provenance: HAND-DERIVED. Each sample is a small original program; expected spans are read off the source text. Lua block grammar: Lua 5.4 reference manual, section 3.3.4 (control structures) and 3.4.11 (function definitions).
import { describe, expect, it } from 'vitest'
import { extractLua } from '../src/languages/lua.js'
import { parseSymbolsAsIndexed } from '../src/parser.js'

const spans = (src: string): Record<string, string> =>
  Object.fromEntries(extractLua(src, 'a.lua').symbols.filter((s) => s.kind === 'function').map((s) => [s.name, `${s.lineStart}-${s.lineEnd}`]))
const parents = (src: string): Record<string, string | undefined> =>
  Object.fromEntries(extractLua(src, 'a.lua').symbols.filter((s) => s.kind === 'function').map((s) => [s.name, s.parent]))

describe('a function ends at its own end keyword', () => {
  it('an if whose branch shares its line with the test does not close the function early', () => {
    const src = [
      'local M = {}',
      'function M.second(a, b)',
      '  local x',
      '  if a then x = 1',
      '  elseif b then x = 2',
      '  end',
      '  return x',
      'end',
      'function M.after(n)',
      '  return n',
      'end',
      '',
    ].join('\n')
    expect(spans(src)).toEqual({ second: '2-8', after: '9-11' })
    expect(parents(src).after).toBe('M')
  })

  it('an end that closes a line of code closes its block', () => {
    const src = [
      'function first(a, b)',
      '  local x',
      '  if a then x = 1',
      '  elseif b then x = 2',
      '  else x = 3 end',
      '  return x',
      'end',
      'function second(n)',
      '  for i = 1, n do',
      '    if i == 3 then',
      '      return i end',
      '  end',
      '  return 0',
      'end',
      'function third() return 3 end',
      '',
    ].join('\n')
    expect(spans(src)).toEqual({ first: '1-7', second: '8-14', third: '15-15' })
  })

  it('a nested function and a callback body keep their own ends', () => {
    const src = [
      'function outer(list)',
      '  table.sort(list, function(a, b)',
      '    return a < b',
      '  end)',
      '  local function inner(z)',
      '    while z > 0 do z = z - 1',
      '    end',
      '    return z',
      '  end',
      '  return inner(1)',
      'end',
      'function later() return 1 end',
      '',
    ].join('\n')
    const s = spans(src)
    expect(s.outer).toBe('1-11')
    expect(s.inner).toBe('5-9')
    expect(s.later).toBe('12-12')
    expect(parents(src).inner).toBe('outer')
    expect(parents(src).later).toBe('')
  })
})

describe('nearby shapes stay as they were', () => {
  it('repeat with until opens no end', () => {
    const src = ['function a()', '  local n = 0', '  repeat', '    n = n + 1', '  until n > 3', '  return n', 'end', 'function b()', '  return 1', 'end', ''].join('\n')
    expect(spans(src)).toEqual({ a: '1-7', b: '8-10' })
  })

  it('a one-line function and a keyword inside a string or comment count nothing', () => {
    const src = [
      'function a() return 1 end',
      'function b()',
      '  local s = "end if do function"',
      '  -- end end end',
      '  return s',
      'end',
      "function c() return 'end' end",
      '',
    ].join('\n')
    expect(spans(src)).toEqual({ a: '1-1', b: '2-6', c: '7-7' })
  })

  it('stacked closes on one line and a wrapped condition still pair', () => {
    const src = [
      'function a(x, y)',
      '  if x then',
      '    if y then',
      '      return 1',
      '    end end',
      '  if x and',
      '     y then',
      '    return 2',
      '  end',
      '  return 3',
      'end',
      'function b() return 1 end',
      '',
    ].join('\n')
    expect(spans(src)).toEqual({ a: '1-11', b: '12-12' })
  })
})

describe('through the indexing entry point', () => {
  it('lists the function after an if with a statement on its line', () => {
    const src = 'local M = {}\nfunction M.a(x)\n  if x then x = 1\n  elseif x == 2 then x = 3\n  end\n  return x\nend\nfunction M.b() return 1 end\n'
    const got = parseSymbolsAsIndexed(src, 'a.lua', 'lua').filter((s) => s.kind === 'function')
    expect(got.map((s) => `${s.name} ${s.lineStart}-${s.lineEnd} ${s.parent ?? ''}`)).toEqual(['a 2-7 M', 'b 8-8 M'])
  })
})
