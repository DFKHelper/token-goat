/** npm starts token-goat through a link in its bin folder, and Node keeps the link in process.argv[1]. A path built from that raw entry points into the folder of the link, where our own files are not; installEntryPath in src/process_util.ts follows the link. This guard fails when a source file reads the entry (index 1 of process.argv, however spelled) outside the short list below, each use with its reason. It sees code only: a comment or a string that names process.argv[1] is not a read, and an argv array handed in as a parameter (not read from process) is out of its sight. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const SRC = path.resolve(import.meta.dirname, '../../src')

/** Reads of the entry that are allowed, keyed `file::function` with the number of reads in it. */
const ALLOWED: ReadonlyMap<string, { readonly count: number; readonly reason: string }> = new Map([
  ['process_util.ts::installEntryPath', { count: 1, reason: 'the one reader: the default of its `entry` parameter, which it then follows through resolveSymlinkChain' }],
  ['cli.ts::buildProgram', { count: 1, reason: 'rebuilds argv as typed for commander --help; it names no file of ours and opens nothing' }],
  ['cli.ts::run', { count: 1, reason: 'the default of its argv parameter: the whole word list handed to commander, never read as a file' }],
  ['env_proxy.ts::rerunWithEnvProxy', { count: 1, reason: 'the default of its argv parameter: the words are passed to a re-run of the same node program, as typed' }],
  ['main.ts::(module)', { count: 1, reason: 'reads the word list once and hands it to the server attempts and to run, as typed; opens nothing' }],
])

/** Argv methods and properties that never hand over the entry itself. */
const SAFE_MEMBERS = new Set(['length', 'includes', 'indexOf', 'some', 'join'])

function numericLiteral(node: ts.Expression | undefined): number | undefined {
  return node !== undefined && ts.isNumericLiteral(node) ? Number(node.text) : undefined
}

function isProcessArgv(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return ts.isIdentifier(node.expression) && node.expression.text === 'process' && node.name.text === 'argv'
  if (ts.isElementAccessExpression(node)) return ts.isIdentifier(node.expression) && node.expression.text === 'process' && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'argv'
  return false
}

/** True when the use of `argv` (the node standing for process.argv) can reach the entry at index 1. */
function mayReachEntry(node: ts.Node): boolean {
  const parent = node.parent
  if (ts.isElementAccessExpression(parent) && parent.expression === node) {
    const at = numericLiteral(parent.argumentExpression)
    return at === undefined || at === 1
  }
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    if (SAFE_MEMBERS.has(parent.name.text)) return false
    if (parent.name.text === 'slice' && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
      const from = numericLiteral(parent.parent.arguments[0])
      return from === undefined || from < 2
    }
    return true
  }
  return true
}

function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText()
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text
  }
  return '(module)'
}

/** Every read of the entry in `source`, as `function` names (one per read), found by shape so a spelling that skips `process.argv[1]` still counts. */
function entryReads(source: string): string[] {
  const sf = ts.createSourceFile('probe.ts', source, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (isProcessArgv(node) && mayReachEntry(node)) found.push(enclosingName(node))
    // `const { argv } = process` hands the array over under another name, so the use of it cannot be told from here.
    if (ts.isObjectBindingPattern(node) && ts.isVariableDeclaration(node.parent) && node.parent.initializer !== undefined
      && ts.isIdentifier(node.parent.initializer) && node.parent.initializer.text === 'process'
      && node.elements.some((e) => (e.propertyName ?? e.name).getText() === 'argv')) found.push(enclosingName(node))
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

function sourcesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name.startsWith('.') || e.name === 'node_modules' ? [] : sourcesUnder(p)
    return e.name.endsWith('.ts') ? [p] : []
  })
}

function liveReads(): Map<string, number> {
  const counts = new Map<string, number>()
  for (const file of sourcesUnder(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/')
    for (const fn of entryReads(fs.readFileSync(file, 'utf8'))) counts.set(`${rel}::${fn}`, (counts.get(`${rel}::${fn}`) ?? 0) + 1)
  }
  return counts
}

describe('the entry path is read only through installEntryPath', () => {
  it('finds every spelling of a read of process.argv[1]', () => {
    const planted = [
      'function a() { return process.argv[1] }',
      'function a() { return process.argv.at(1) }',
      'function a() { const [, entry] = process.argv; return entry }',
      'function a() { const { argv } = process; return argv[1] }',
      "function a() { return process['argv'][1] }",
      'function a(i: number) { return process.argv[i] }',
      'function a() { return process.argv.slice(1)[0] }',
      'function a() { return [...process.argv] }',
      'const a = () => process.argv[1]',
    ]
    for (const src of planted) expect(entryReads(src), src).toEqual(['a'])
  })

  it('lets pass what never holds the entry, and ignores comments and strings', () => {
    const quiet = [
      'function a() { return process.argv.slice(2) }',
      'function a() { return process.argv[0] }',
      'function a() { return process.argv[2] }',
      'function a() { return process.argv.length }',
      'function a() { return process.argv.includes("--x") }',
      '// process.argv[1] named in a comment\nfunction a() { return 1 }',
      'const s = "process.argv[1]"',
    ]
    for (const src of quiet) expect(entryReads(src), src).toEqual([])
  })

  it('reads the entry in the listed places only, as many times as listed', () => {
    const live = liveReads()
    pinnedPopulation({ what: 'src files reading the process entry', items: [...live.keys()], floor: 1, mustInclude: ['process_util.ts::installEntryPath'] })
    const unlisted = [...live].filter(([key, count]) => ALLOWED.get(key)?.count !== count).map(([key, count]) => `${key} x${count}`)
    expect(unlisted, 'a read of the process entry outside the list: use installEntryPath from src/process_util.ts, or list the use with its reason').toEqual([])
    const gone = [...ALLOWED.keys()].filter((key) => !live.has(key))
    expect(gone, 'a listed use that no longer exists: remove its row').toEqual([])
  })
})
