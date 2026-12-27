/** Every language whose imports the extractor reads, but the import graph never resolves, is named untraced, so `importers` says "not traced" and not "none". */
// Provenance: HAND-DERIVED. The probe lines are import statements written from each language's reference syntax; the set of extensions comes from the extractor's own dispatch, found by comparing its answer with the generic fallback's.
import { describe, expect, it } from 'vitest'

import { extractImports } from '../src/import_export_extract.js'
import { untracedLanguageOf } from '../src/import_graph.js'
import { EXTENSION_LANGUAGE } from '../src/language_specs.js'

/** Extensions whose relative specifiers the graph resolves itself, so they are never untraced. */
const TRACED = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '.astro', '.py', '.css'])

const PROBES = [
  'import "a"\nimport ( "b" )\n',
  'use a::b;\nuse c::{d, e};\n',
  '#include <a.h>\n#include "b.h"\n',
  '@import "a", "b";\n@use "c";\n@forward "d";\n',
  "require 'a'\nrequire_relative 'b'\n",
  'import a.b.C;\nimport static d.E.f;\n',
  'using A.B;\nusing static C.D;\n',
  'alias Foo.Bar\nimport Baz\nuse Qux\nrequire Quux\n',
  'module "m" {\n  source = "./a"\n}\n',
  'include "a"\nload("b")\nsource a.sh\n. b.sh\n',
  'with A.B;\nuse C;\nimport qualified D.E as F\nimport Foo\n',
  'include a.thrift\nnamespace go x\n',
  '-include("a.hrl").\n-import(b, [c/1]).\n',
  'import Foundation\n@import UIKit;\n#import "a.h"\n',
  'use strict;\nuse Foo::Bar;\nrequire Baz::Qux;\n',
  'require("a")\ndofile("b")\n',
  '{% include "a" %}\n{% render "b" %}\n',
]

describe('untracedLanguageOf covers every language the extractor reads', () => {
  it('names each extension whose imports differ from the generic fallback and are not resolved', () => {
    const generic = PROBES.map((p) => JSON.stringify(extractImports(p, '.zzznotalanguage')))
    const missed: string[] = []
    for (const ext of EXTENSION_LANGUAGE.keys()) {
      if (TRACED.has(ext)) continue
      const special = PROBES.some((p, i) => {
        const got = extractImports(p, ext)
        return got.length > 0 && JSON.stringify(got) !== generic[i]
      })
      if (special && untracedLanguageOf(`x${ext}`) === null) missed.push(ext)
    }
    expect(missed).toEqual([])
  })

  it.each(['_vars.scss', 'a.sass', 'a.less', 'a.ex', 'a.exs', 'main.tf', 'a.thrift', 'a.mm', 'a.pl', 'a.sol', 'a.sh'])('names %s untraced', (file) => {
    expect(untracedLanguageOf(file)).not.toBeNull()
  })

  it.each(['a.ts', 'a.py', 'a.vue', 'a.css', 'a.json', 'a.md'])('leaves %s traced or without imports', (file) => {
    expect(untracedLanguageOf(file)).toBeNull()
  })
})
