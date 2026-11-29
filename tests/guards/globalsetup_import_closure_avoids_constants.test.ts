/** Guard: no vitest globalSetup file reaches src/constants.ts through a static import, because globalSetup runs before the worker-only isolate-home setup sets TOKEN_GOAT_HOME, and constants.ts resolves the data dir at load. Edges are static imports and a dynamic import() outside any function body (it runs at load); a dynamic import() inside a function body is not walked, so it stays allowed. Provenance: HAND-DERIVED from the load order in vitest.config.ts and tests/setup/isolate-home.ts (the global setup is a separate module graph from the workers). Specifiers come from the TypeScript AST, so comments and strings are never read as imports; a relative specifier that does not resolve fails the guard rather than being skipped. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const FORBIDDEN = 'src/constants.ts'

/** The globalSetup entries named in vitest.config.ts, as repo-relative paths; an unreadable config fails loudly. */
function globalSetupFiles(root: string = ROOT): string[] {
  const config = readFileSync(path.join(root, 'vitest.config.ts'), 'utf8')
  const array = /globalSetup:\s*\[([^\]]*)\]/.exec(config)
  if (array === null) throw new Error('vitest.config.ts names no globalSetup array this guard can read')
  return [...array[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => path.posix.normalize(m[1]))
}

/** The module specifiers a file loads: every static import, export-from and import-equals, and every dynamic import() outside a function body (it runs at load). */
function importSpecifiers(root: string, file: string): string[] {
  const text = readFileSync(path.join(root, file), 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false)
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      specifiers.push(node.moduleReference.expression.text)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [target] = node.arguments
      if (target === undefined || !ts.isStringLiteralLike(target)) throw new Error(`${file} has a top-level import() whose specifier is not a literal this guard can walk`)
      specifiers.push(target.text)
    }
    if (ts.isFunctionLike(node)) return
    ts.forEachChild(node, visit)
  }
  visit(source)
  return specifiers
}

/** The repo-relative file a relative specifier names, trying the TypeScript source a `.js` specifier stands for; undefined when none exists. */
function resolveRelative(root: string, from: string, specifier: string): string | undefined {
  const base = path.resolve(root, path.dirname(from), specifier)
  const stem = base.replace(/\.js$/, '')
  const candidates = [base, `${stem}.ts`, `${stem}.mjs`, `${base}.ts`, `${base}.mjs`, `${base}.js`, path.join(base, 'index.ts')]
  const hit = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile())
  return hit === undefined ? undefined : path.relative(root, hit).split(path.sep).join('/')
}

/** The import chain from an entry file to the forbidden module, entry first, or undefined when the static closure never reaches it. */
function chainTo(root: string, entry: string, forbidden: string = FORBIDDEN): string[] | undefined {
  const parent = new Map<string, string | null>([[entry, null]])
  const queue = [entry]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (next === forbidden) {
      const chain: string[] = []
      for (let at: string | null | undefined = next; at !== null && at !== undefined; at = parent.get(at)) chain.unshift(at)
      return chain
    }
    for (const specifier of importSpecifiers(root, next)) {
      if (!specifier.startsWith('.')) continue
      const target = resolveRelative(root, next, specifier)
      if (target === undefined) throw new Error(`${next} imports ${specifier}, which resolves to no source file this guard can walk`)
      if (!parent.has(target)) {
        parent.set(target, next)
        queue.push(target)
      }
    }
  }
  return undefined
}

describe('vitest globalSetup static import closure', () => {
  it('walks at least one globalSetup file, and the forbidden module exists', () => {
    expect(globalSetupFiles().length, 'vitest.config.ts names globalSetup files').toBeGreaterThan(0)
    expect(existsSync(path.join(ROOT, FORBIDDEN)), `${FORBIDDEN} exists`).toBe(true)
  })

  it('never reaches src/constants.ts through a static import', () => {
    for (const entry of globalSetupFiles()) {
      const chain = chainTo(ROOT, entry)
      expect(chain === undefined ? '' : chain.join(' -> '), `globalSetup ${entry} loads ${FORBIDDEN} at import time`).toBe('')
    }
  })
})

describe('the closure walker on fixture graphs', () => {
  let fixtureRoot: string | undefined

  afterEach(() => {
    if (fixtureRoot !== undefined) rmSync(fixtureRoot, { recursive: true, force: true })
    fixtureRoot = undefined
  })

  /** A temp-dir repo whose globalSetup file `setup.ts` has the given text and which holds the forbidden module. */
  function fixture(setup: string): string {
    fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'tg-globalsetup-guard-'))
    mkdirSync(path.join(fixtureRoot, 'src'))
    writeFileSync(path.join(fixtureRoot, 'src', 'constants.ts'), 'export const DATA = 1\n')
    writeFileSync(path.join(fixtureRoot, 'setup.ts'), setup)
    return fixtureRoot
  }

  // Provenance: HAND-DERIVED from the walker's rule (a dynamic import() is an edge only outside a function body, so one inside a function is not).
  it('a dynamic import() inside a function body is not walked, so the closure stays clean', () => {
    const root = fixture("export async function setup(): Promise<void> {\n  await import('./src/constants.js')\n}\n")
    expect(chainTo(root, 'setup.ts', FORBIDDEN), 'a dynamic import was walked as a static edge').toBeUndefined()
  })

  // Provenance: HAND-DERIVED from the load order: a top-level await import() runs when the setup module loads, so it is an edge like a static import.
  it('a top-level await import() is walked and reported with its chain', () => {
    const root = fixture("await import('./src/constants.js')\nexport {}\n")
    expect(chainTo(root, 'setup.ts', FORBIDDEN), 'a top-level dynamic import of the forbidden module was missed').toEqual(['setup.ts', 'src/constants.ts'])
  })

  // Provenance: HAND-DERIVED from the rule that a walker which cannot resolve an edge fails loud, as it does for an unresolved relative specifier.
  it('a top-level import() whose specifier is not a literal fails the walk', () => {
    const root = fixture("const name = './src/constants.js'\nawait import(name)\nexport {}\n")
    expect(() => chainTo(root, 'setup.ts', FORBIDDEN), 'a top-level import() with a non-literal specifier was skipped').toThrow(/whose specifier is not a literal/)
  })

  it('the same graph with a static import is reported with its chain', () => {
    const root = fixture("import './src/constants.js'\nexport {}\n")
    expect(chainTo(root, 'setup.ts', FORBIDDEN), 'a static import of the forbidden module was missed').toEqual(['setup.ts', 'src/constants.ts'])
  })
})
