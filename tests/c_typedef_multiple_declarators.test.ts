import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

// Fixtures are HAND-DERIVED from the C and C++ grammar: one typedef may declare several names, one per comma-separated declarator, each with its own pointer, array or function-pointer shape.

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-c-typedef-'))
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

async function symbolNames(name: string, content: string): Promise<string[]> {
  const result = await parseFile(write(name, content))
  return result.symbols.map((s) => s.name).sort()
}

describe('C typedefs that declare more than one name', () => {
  it('nearest valid: a typedef with a single declarator is indexed', async () => {
    expect(await symbolNames('single.c', 'typedef int myint;\n')).toEqual(['myint'])
  })

  it('indexes both names of a pointer-alias typedef', async () => {
    expect(await symbolNames('pair.c', 'typedef unsigned int UINT, *PUINT;\n')).toEqual(['PUINT', 'UINT'])
  })

  it('indexes every alias of a struct typedef that names a pointer too', async () => {
    const content = ['typedef struct _FOO {', '  int a;', '} FOO, *PFOO;'].join('\n')
    expect(await symbolNames('foo.c', content)).toEqual(expect.arrayContaining(['FOO', 'PFOO']))
  })

  it('indexes three declarators in one typedef, including an array', async () => {
    expect(await symbolNames('three.c', 'typedef int A, *B, C[4];\n')).toEqual(['A', 'B', 'C'])
  })

  it('indexes both names when one declarator is a function pointer', async () => {
    expect(await symbolNames('fnptr.c', 'typedef void (*Handler)(int), *PHandler;\n')).toEqual(['Handler', 'PHandler'])
  })

  it('indexes every declarator the same way in a C++ file', async () => {
    expect(await symbolNames('pair.cpp', 'typedef unsigned int UINT, *PUINT;\n')).toEqual(['PUINT', 'UINT'])
  })
})
