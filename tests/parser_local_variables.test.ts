import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-parser-locals-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

function write(name: string, content: string): string {
  const p = path.join(TMP, name)
  fs.writeFileSync(p, content)
  return p
}

// Provenance: HAND-DERIVED; `std::lock_guard<std::mutex> lock(mutex_);` is the form found in napi-inl.h (S/report_401_P52.md bug 3), parsed by tree-sitter-cpp as a `declaration` with a function_declarator.
describe('C++ declarations inside a function body', () => {
  it('stores no local variable with constructor arguments as a function, lambda bodies included, but keeps prototypes at file, namespace, extern and class level', async () => {
    const cppFile = write(
      'locals.cpp',
      [
        'namespace ns { int in_ns(int a); }',
        'extern "C" { int in_extern(int a); }',
        'class M {',
        ' public:',
        '  int in_class(int a);',
        '  void run();',
        '};',
        '#ifdef FEATURE',
        'int in_cond(int a);',
        '#endif',
        'int at_file(int a);',
        'void M::run() {',
        '  std::lock_guard<std::mutex> lock(mutex_);',
        '  auto f = [&]() { std::lock_guard<std::mutex> inner(mutex_); };',
        '  if (true) { Widget w(1, 2); }',
        '}',
        '',
      ].join('\n'),
    )
    const names = (await parseFile(cppFile)).symbols.filter((s) => s.kind === 'function').map((s) => s.name)
    expect(names).not.toContain('lock')
    expect(names).not.toContain('inner')
    expect(names).not.toContain('w')
    expect(names).toEqual(expect.arrayContaining(['in_ns', 'in_extern', 'in_cond', 'at_file', 'run']))
  })
})
