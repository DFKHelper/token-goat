/** Regression: a method declared inside `template <...>` in a class got no parent, and a conversion operator to a type holding a parenthesis was cut at the first one. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cpp-templated-'))
})
afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function functionRows(name: string, source: string): Promise<string[]> {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, source)
  return (await parseFile(file)).symbols.filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}/${s.parent ?? ''}`)
}

const lines = (...l: string[]): string => l.join('\n') + '\n'

describe('a method declared inside a template in a class', () => {
  it('has the class as its parent, declared or defined', async () => {
    // HAND-DERIVED: line numbers count from the first line of the literal.
    const source = lines(
      'class Box {', // 1
      ' public:', // 2
      '  template <typename T>', // 3
      '  void put(T value);', // 4
      '  template <typename T>', // 5
      '  T take() { return T(); }', // 6
      '  void plain();', // 7
      '};', // 8
    )
    for (const name of ['t.h', 't.hpp', 't.cpp']) {
      expect(await functionRows(name, source), name).toEqual(['put@4/Box', 'take@6/Box', 'plain@7/Box'])
    }
  })

  it('leaves a file-level template function without a parent', async () => {
    const source = lines('template <typename T>', 'void free_fn(T value);', 'template <typename T>', 'T other() { return T(); }')
    expect(await functionRows('free.h', source)).toEqual(['free_fn@2/', 'other@4/'])
  })
})

describe('a conversion operator to a type holding a parenthesis', () => {
  it('is named whole, declared or defined', async () => {
    const source = lines(
      'class Holder {', // 1
      ' public:', // 2
      '  operator std::function<void(int)>() const;', // 3
      '  operator std::function<int(int, int)>() const { return {}; }', // 4
      '  operator bool() const { return true; }', // 5
      '};', // 6
    )
    for (const name of ['c.h', 'c.cpp']) {
      expect(await functionRows(name, source), name).toEqual([
        'operator std::function<void(int)>@3/Holder',
        'operator std::function<int(int, int)>@4/Holder',
        'operator bool@5/Holder',
      ])
    }
  })
})
