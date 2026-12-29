/** Body folds for the function kinds of component, Apex and SQL files. Fixture provenance: HAND-DERIVED, synthetic source written for this test; the expected line numbers are counted from the text below, independently of the adapters. The rows go through the real index (indexFileSync) and read the stored symbol rows back. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { planBodyFolds } from '../src/code_fold.js'
import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/util.js'
import { indexableDir } from './helpers/temp-config.js'

interface Row { name: string; kind: string; line_start: number; line_end: number }

const VUE = [
  '<script setup>', // 1
  'function wrappedHeader(', // 2
  '  first,', // 3
  '  second,', // 4
  ') {', // 5
  '  const brace = "}"', // 6
  '  function nestedHelper() {', // 7
  '    return 1', // 8
  '  }', // 9
  '  return nestedHelper() + first', // 10
  '}', // 11
  'function after() {', // 12
  '  return 2', // 13
  '}', // 14
  '</script>', // 15
  '',
].join('\n')

const APEX = [
  'public class Svc {', // 1
  '    public static Integer wrappedHeader(', // 2
  '        Integer first,', // 3
  '        Integer second', // 4
  '    ) {', // 5
  "        String brace = '}';", // 6
  '        return first;', // 7
  '    }', // 8
  '    public void after() {', // 9
  "        String open = '{';", // 10
  '        return;', // 11
  '    }', // 12
  '}', // 13
  '',
].join('\n')

const SQL = [
  'CREATE FUNCTION wrapped_header(', // 1
  '  first integer,', // 2
  '  second integer', // 3
  ') RETURNS integer AS $$', // 4
  'BEGIN', // 5
  "  PERFORM 'end;';", // 6
  '  BEGIN', // 7
  '    first := first + 1;', // 8
  '  END;', // 9
  '  RETURN first + second;', // 10
  'END;', // 11
  '$$ LANGUAGE plpgsql;', // 12
  '', // 13
  'CREATE PROCEDURE after_proc()', // 14
  'LANGUAGE plpgsql', // 15
  'AS $$', // 16
  'BEGIN', // 17
  '  NULL;', // 18
  'END;', // 19
  '$$;', // 20
  '',
].join('\n')

// [file name, symbol name, kind, first line, last line, source]
const CASES: Array<[string, string, string, number, number, string]> = [
  ['Fold.vue', 'wrappedHeader', 'sfc_script_function', 2, 11, VUE],
  ['Fold.vue', 'after', 'sfc_script_function', 12, 14, VUE],
  ['Fold.cls', 'wrappedHeader', 'apex_method', 2, 8, APEX],
  ['Fold.cls', 'after', 'apex_method', 9, 12, APEX],
  ['fold_fn.sql', 'wrapped_header', 'sql_function', 1, 12, SQL],
  ['fold_proc.sql', 'after_proc', 'sql_procedure', 14, 20, SQL],
]

const written: string[] = []
afterEach(() => {
  for (const f of written.splice(0)) fs.rmSync(f, { force: true })
})

function indexed(name: string, source: string): Row[] {
  const file = path.join(indexableDir(), `${process.pid}-${name}`)
  fs.writeFileSync(file, source)
  written.push(file)
  indexFileSync(normalizePath(file))
  return getDb(globalDbPath()).prepare('SELECT name, kind, line_start, line_end FROM symbols WHERE file_path = ?').all(normalizePath(file)) as Row[]
}

describe('function kinds of component, Apex and SQL files', () => {
  it.each(CASES)('%s: %s (%s) ends on its own last line', (file, name, kind, first, last, source) => {
    const row = indexed(file, source).find((r) => r.name === name && r.kind === kind)
    expect(row, `${name} stored as ${kind}`).toBeDefined()
    expect([row?.line_start, row?.line_end]).toEqual([first, last])
  })

  it.each(CASES.filter(([, , , first, last]) => last - first >= 3))('%s: %s (%s) folds its body to its last line', (file, name, kind, first, last, source) => {
    const spans = indexed(file, source)
      .filter((r) => r.kind === kind)
      .map((r) => ({ name: r.name, kind: r.kind, lineStart: r.line_start, lineEnd: r.line_end }))
    const total = source.split('\n').length - 1
    const rows = Array.from({ length: total }, (_, i) => ({ no: i + 1 }))
    const folds = planBodyFolds(rows, spans, 1, 3)
    const fold = folds.find((f) => f.name === name)
    expect(fold, `${name} folded`).toBeDefined()
    expect(fold?.lastLine).toBe(last)
    expect(fold?.firstLine).toBeGreaterThan(first)
  })
})
