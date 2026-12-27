/** Lua: a function ends at its own `end`, however the inner callbacks and conditions are written. */
import { describe, expect, it } from 'vitest'

import { extractLua } from '../src/languages/lua.js'

function spans(lines: string[]): string[] {
  return extractLua(lines.join('\n'), 'm.lua').symbols.filter((s) => s.kind === 'function').map((s) => `${s.name} ${s.lineStart}-${s.lineEnd}`)
}

describe('Lua blocks are read whole', () => {
  // HAND-DERIVED: line numbers counted by hand from the snippets; the syntax follows the Lua 5.4 reference manual section 3.3.4 (if, while, for end with `end`).
  it('keeps the function open past callbacks closed by end, with an argument after', () => {
    const got = spans([
      'local M = {}', // 1
      '', // 2
      'function M.setup(opts)', // 3
      '  vim.keymap.set("n", "x", function()', // 4
      '    run()', // 5
      '  end, { desc = "x" })', // 6
      '  vim.defer_fn(function()', // 7
      '    later()', // 8
      '  end, 100)', // 9
      '  (function()', // 10
      '    now()', // 11
      '  end)()', // 12
      'end', // 13
      '', // 14
      'function M.after()', // 15
      'end', // 16
    ])
    expect(got).toEqual(['setup 3-13', 'after 15-16'])
  })

  it('keeps the function open past an if with the condition in brackets and one over two lines', () => {
    const got = spans([
      'function M.run(a, b)', // 1
      '  if(a) then', // 2
      '    one()', // 3
      '  end', // 4
      '  if a and', // 5
      '     b then', // 6
      '    two()', // 7
      '  end', // 8
      '  while(a) do', // 9
      '    a = false', // 10
      '  end', // 11
      'end', // 12
      '', // 13
      'function M.next()', // 14
      'end', // 15
    ])
    expect(got).toEqual(['run 1-12', 'next 14-15'])
  })

  it('keeps ordinary blocks and a plain end callback as they were', () => {
    const got = spans([
      'function M.plain(t)', // 1
      '  for _, v in ipairs(t) do', // 2
      '    if v then', // 3
      '      use(v)', // 4
      '    end', // 5
      '  end', // 6
      '  each(t, function(v)', // 7
      '    use(v)', // 8
      '  end)', // 9
      'end', // 10
      'function M.tail() end', // 11
    ])
    expect(got).toEqual(['plain 1-10', 'tail 11-11'])
  })

  it('ends a wait for a wrapped condition at the next function', () => {
    // A condition that never reaches its then: the next definition is still found with its own span.
    const got = spans(['function M.a()', '  if x and', '    y', 'end', 'function M.b()', 'end'])
    expect(got).toContain('b 5-6')
  })
})
