/** The import graph traces relative specifiers and Python modules; every other import form is named as not traced and never answered with "none". */
// Provenance: HAND-DERIVED. The files and their imports are written out below; Python's rule (a leading dot is the importing folder, `a.b` is a/b.py or a/b/__init__.py, a script's own folder is on its path) is from https://docs.python.org/3/reference/import.html.
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { computeAffected, runAffected } from '../src/affected.js'
import { runArch } from '../src/graph_analysis.js'
import { runDeps } from '../src/graph_inspection.js'

let root: string

function put(rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), text)
}

function capture(fn: () => number): { code: number; out: string; err: string } {
  let out = ''
  let err = ''
  const o = process.stdout.write.bind(process.stdout)
  const e = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: unknown) => { out += String(c); return true }) as typeof process.stdout.write
  process.stderr.write = ((c: unknown) => { err += String(c); return true }) as typeof process.stderr.write
  try {
    return { code: fn(), out, err }
  } finally {
    process.stdout.write = o
    process.stderr.write = e
  }
}

function importers(rel: string, json = false): { code: number; out: string; err: string } {
  return capture(() => runDeps({ file: path.join(root, rel), importers: true, ...(json ? { json: true } : {}) }))
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-untraced-')))
  put('scripts/entity_document.py', 'CHUNK = 1\n')
  put('scripts/extract_entities.py', 'try:\n    from .entity_document import CHUNK\nexcept ImportError:\n    from entity_document import CHUNK\n')
  put('scripts/sibling_only.py', 'from entity_document import CHUNK\n')
  put('pkg/__init__.py', '')
  put('pkg/core.py', 'X = 1\n')
  put('pkg/sub/__init__.py', '')
  put('pkg/sub/leaf.py', 'from .. import core\nfrom ..core import X\n')
  put('app.py', 'import pkg.core\nfrom pkg.sub import leaf\nimport os\n')
  put('lonely.py', 'Y = 2\n')
  put('deep/logging.py', 'L = 1\n')
  put('deep/inner/user.py', 'import logging\n')
  put('deep/inner/sib.py', 'S = 1\n')
  put('deep/inner/user2.py', 'import sib\n')
  put('backend/app/__init__.py', '')
  put('backend/app/models.py', 'M = 1\n')
  put('backend/app/views.py', 'import app.models\n')
  put('backend/app/logging.py', 'L = 2\n')
  put('backend/app/sub/__init__.py', '')
  put('backend/app/sub/uses_logging.py', 'import logging\n')
  put('rootmod.py', 'R = 1\n')
  put('deep/inner/user3.py', 'import rootmod\n')
  put('go/util/util.go', 'package util\n\nfunc U() int { return 1 }\n')
  put('go/main.go', 'package main\n\nimport "example.com/m/go/util"\n\nfunc main() { util.U() }\n')
  put('src/lib/b.ts', 'export const b = 1\n')
  put('src/a.ts', "import { b } from '@/lib/b'\nexport const a = b\n")
  put('src/plain.ts', 'export const p = 1\n')
  put('src/user.ts', "import { p } from './plain.js'\nexport const u = p\n")
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: root, stdio: 'ignore' }) }
  git('init')
  git('add', '-A')
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('python imports resolve from the package root below the project root', () => {
  // Provenance: HAND-DERIVED from Python's rule: backend/ is on sys.path when backend/app is a package, so app.models is backend/app/models.py; a one-part name never names a sibling file of a package.
  it('a dotted import below the root finds its file', () => {
    expect(importers('backend/app/models.py').out).toContain('backend/app/views.py')
  })
  it('a one-part import never names a file in a package folder that is not the importer own', () => {
    expect(importers('backend/app/logging.py').out).not.toContain('backend/app/sub/uses_logging.py')
  })
})

describe('python imports are resolved inside the project', () => {
  it('a relative import and a same-folder import both name their importer', () => {
    const r = importers('scripts/entity_document.py')
    expect(r.out).toContain('scripts/extract_entities.py')
    expect(r.out).toContain('scripts/sibling_only.py')
  })

  it('an absolute dotted module and a from-import of a submodule resolve from the project root', () => {
    expect(importers('pkg/core.py').out).toContain('app.py')
    expect(importers('pkg/sub/leaf.py').out).toContain('app.py')
  })

  it('a parent-relative import resolves, and a package resolves through __init__.py', () => {
    expect(importers('pkg/core.py').out).toContain('pkg/sub/leaf.py')
    expect(importers('pkg/sub/__init__.py').out).toContain('app.py')
  })

  it('an absolute import never resolves to a module of an enclosing package between the importer and the root', () => {
    expect(importers('deep/logging.py').out).toBe('(no project file imports it)\n')
  })

  it('an absolute import still resolves from the importing file\'s own folder and from the project root', () => {
    expect(importers('deep/inner/sib.py').out).toContain('deep/inner/user2.py')
    expect(importers('rootmod.py').out).toContain('deep/inner/user3.py')
  })

  it('a module nothing imports still says so', () => {
    expect(importers('lonely.py').out).toBe('(no project file imports it)\n')
  })
})

describe('imports that are not traced are never answered with none', () => {
  it('importers of a Go file name Go as not traced, in plain and json output', () => {
    const plain = importers('go/util/util.go')
    expect(plain.out).not.toContain('no project file imports it')
    expect(plain.out).toContain('not traced')
    expect(plain.out).toContain('go')
    const json = JSON.parse(importers('go/util/util.go', true).out) as { notTraced?: string; importedBy?: unknown }
    expect(json.notTraced).toBe(plain.out.trim())
    expect(json.importedBy).toBeUndefined()
  })

  it('importers of a file that only an alias import reaches carries the notice with the none', () => {
    const plain = importers('src/lib/b.ts')
    expect(plain.out).toContain('no project file imports it')
    expect(plain.out).toContain('not traced')
    expect(plain.out).toContain('path-alias')
    const json = JSON.parse(importers('src/lib/b.ts', true).out) as { notTraced?: string }
    expect(json.notTraced).toContain('path-alias')
  })

  it('a traced relative import of a plain file is answered without a notice', () => {
    const r = importers('src/plain.ts')
    expect(r.out).toContain('src/user.ts')
    expect(r.out).not.toContain('not traced')
  })

  it('arch names the untraced forms in plain and json output with the same words', () => {
    const plain = capture(() => runArch({ cwd: root }))
    expect(plain.out).toContain('not traced')
    const json = JSON.parse(capture(() => runArch({ cwd: root, json: true })).out) as { notTraced?: string }
    expect(json.notTraced).toBeDefined()
    expect(plain.out).toContain(json.notTraced)
  })

  it('affected names them in json and on stderr, keeping stdout paths only under --quiet', () => {
    const res = computeAffected({ files: ['src/lib/b.ts'], cwd: root })
    expect(res.notTraced).toContain('path-alias')
    const quiet = capture(() => runAffected({ files: ['src/lib/b.ts'], cwd: root, quiet: true }))
    expect(quiet.out).toBe('')
    expect(quiet.err).toContain('not traced')
  })
})
