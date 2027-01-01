/** Guard: a folder removal under tests/ never relies on maxRetries. Node 22's rmSync does not retry a folder another process holds open (EBUSY after 1 ms), so maxRetries and retryDelay do nothing there, and CI runs Node 22. Tests remove folders through removeTree (tests/helpers/remove_tree.ts), which waits on its own. The scan walks the TypeScript syntax tree of every file under tests/ and flags each rmSync( call (bare or as fs.rmSync) whose second argument carries maxRetries, or whose options cannot be read as an object literal (a variable or a spread), because it may carry them. A call inside a string or a comment is not a call and is not flagged. What it cannot see: a reference taken without a call (`const rm = fs.rmSync`), and a retry written by another helper. Each exemption is one call site, keyed by file and first argument text, with the reason it must not wait. A stale exemption fails too, so the list only shrinks. */
import { readdirSync, readFileSync, type Dirent } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const SCAN_ROOT = 'tests'
const SOURCE_FILE = /\.(c|m)?(t|j)s$/
const MIN_FILES = 1000
const MIN_CALLS = 100

/** Call sites that may keep a retry option, keyed by `<file>|<first argument text>`. */
const ALLOW = new Map<string, string>([
  ['tests/setup/build-bundle.ts|full', 'maxRetries 1: sweeps an old run folder, which must not wait 20 s'],
  ['tests/setup/build-bundle.ts|root', 'maxRetries 3: sweeps an old run folder, which must not wait 20 s'],
  ['tests/setup/build-bundle.ts|dir', 'maxRetries 3: sweeps an old run folder, which must not wait 20 s'],
  ['tests/install_id.test.ts|target', 'mock wrapper: forwards its caller options unchanged, writes no retry option'],
  ['tests/kimi_uninstall_removal_failure.test.ts|target', 'mock wrapper: forwards its caller options unchanged, writes no retry option'],
  ['tests/native_hook_copy_scanner_hold.test.ts|target', 'mock wrapper: forwards its caller options unchanged, writes no retry option'],
  ['tests/upgrade_old_package_folder.test.ts|target', 'mock wrapper: forwards its caller options unchanged, writes no retry option'],
  ['tests/worker_draining_recovery.test.ts|target', 'mock wrapper: forwards its caller options unchanged, writes no retry option'],
  ['tests/worker_draining_rmfail.test.ts|target', 'mock wrapper: forwards its caller options unchanged, writes no retry option'],
])

type Hit = { key: string; line: number; text: string; reason: string }

function calleeIsRmSync(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === 'rmSync'
  return ts.isPropertyAccessExpression(expr) && expr.name.text === 'rmSync'
}

/** Why an options object may carry a retry, or null when its keys are all known and none is maxRetries. */
function retryReason(options: ts.ObjectLiteralExpression): string | null {
  for (const p of options.properties) {
    if (ts.isSpreadAssignment(p)) return 'options spread in: may carry maxRetries'
    if (p.name === undefined || ts.isComputedPropertyName(p.name)) return 'computed option key: may be maxRetries'
    if ((ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'maxRetries') return 'maxRetries in options'
  }
  return null
}

/** Every rmSync call in one source text: how many there are, and those whose options may carry a retry. */
function scanRmSync(source: string, file: string): { calls: number; hits: Hit[] } {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const hits: Hit[] = []
  let calls = 0
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeIsRmSync(node.expression)) {
      calls += 1
      const [first, options] = node.arguments
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      const key = `${file}|${first ? first.getText(sf) : ''}`
      let reason: string | null = null
      if (options !== undefined) {
        reason = ts.isObjectLiteralExpression(options)
          ? retryReason(options)
          : `options are not an object literal: ${options.getText(sf)}`
      }
      if (reason !== null) hits.push({ key, line, text: node.getText(sf).split('\n')[0] ?? '', reason })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { calls, hits }
}

function testSources(dir: string, acc: string[] = []): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return acc
    throw err
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) testSources(full, acc)
    else if (SOURCE_FILE.test(entry.name)) acc.push(full)
  }
  return acc
}

function testFiles(): readonly string[] {
  return pinnedPopulation({
    what: 'tests/**/*.ts files',
    items: testSources(path.join(ROOT, SCAN_ROOT)).map((abs) => path.relative(ROOT, abs).split(path.sep).join('/')),
    floor: MIN_FILES,
    mustInclude: ['tests/remove_tree.test.ts'],
  })
}

type Scan = { violations: string[]; used: Set<string>; calls: number; files: number }
let scanned: Scan | undefined

/** Scans every test file once; the two rows share the result. */
function scanAll(): Scan {
  if (scanned !== undefined) return scanned
  const violations: string[] = []
  const used = new Set<string>()
  let calls = 0
  const files = testFiles()
  for (const rel of files) {
    const source = readFileSync(path.join(ROOT, rel), 'utf8')
    if (!source.includes('rmSync')) continue
    const scan = scanRmSync(source, rel)
    calls += scan.calls
    for (const hit of scan.hits) {
      if (ALLOW.has(hit.key)) used.add(hit.key)
      else violations.push(`${rel}:${hit.line} ${hit.reason}: ${hit.text}  [key ${hit.key}]`)
    }
  }
  scanned = { violations, used, calls, files: files.length }
  return scanned
}

/** Removal functions of fs and fs/promises: a recursive call to one of them is the removal this guard checks. */
const REMOVAL_NAMES = new Set(['rm', 'rmSync', 'rmdir', 'rmdirSync'])
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises'])
/** A test file that imports the sandbox or calls one of these starts a hook server or worker daemon that can hold a folder. */
const RESIDENT_CALLS = new Set(['startServer', 'startDetachedWorker', 'ensureWorkerAlive'])
const RESIDENT_ARGS = new Set(['hook-server', 'worker'])
const RESIDENT_IMPORT = /(^|\/)hook_server_sandbox(\.[cm]?[jt]s)?$/
/** Text every shape startsResident matches contains: a cheap filter before the syntax tree is built. */
const RESIDENT_TEXT = /hook_server_sandbox|startServer|startDetachedWorker|ensureWorkerAlive|['"`](hook-server|worker)['"`]/
const HELPER_SCOPE = /^tests\/(helpers|setup)\//
/** The one file that may remove a tree recursively: removeTree itself. */
const REMOVE_TREE_FILE = 'tests/helpers/remove_tree.ts'
/** Recursive removals that stay bare, keyed like ALLOW, each with the reason it must not wait 20 s. */
const RECURSIVE_ALLOW = new Map<string, string>([
  ['tests/setup/build-bundle.ts|full', 'best-effort sweep of old run roots: a root a live process holds is skipped, not waited on'],
  ['tests/setup/build-bundle.ts|root', 'maxRetries 3: sweeps an old run folder, which must not wait 20 s'],
  ['tests/setup/build-bundle.ts|dir', 'maxRetries 3: sweeps an old run folder, which must not wait 20 s'],
  ['tests/install_id.test.ts|target', 'mock wrapper: forwards the caller options unchanged to actual.rmSync; the caller owns the flag'],
])

function isRemovalCallee(expr: ts.Expression, aliases: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(expr)) return REMOVAL_NAMES.has(expr.text) || aliases.has(expr.text)
  return ts.isPropertyAccessExpression(expr) && REMOVAL_NAMES.has(expr.name.text)
}

function calleeName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : ''
}

/** Local names a file gives a removal function: `import { rmSync as wipe }` and `const wipe = fs.rmSync`. */
function removalAliases(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && FS_MODULES.has(node.moduleSpecifier.text)) {
      const bindings = node.importClause?.namedBindings
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) if (REMOVAL_NAMES.has((el.propertyName ?? el.name).text)) names.add(el.name.text)
      }
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      if (ts.isPropertyAccessExpression(node.initializer) && REMOVAL_NAMES.has(node.initializer.name.text)) names.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

/** Why a removal call may remove a tree: a `recursive` that is not literal false, or arguments this guard cannot read. */
function recursiveReason(args: ts.NodeArray<ts.Expression>): string | null {
  if (args.some((arg) => ts.isSpreadElement(arg))) return 'arguments spread in: may set recursive'
  const options = args[1]
  if (options === undefined) return null
  if (!ts.isObjectLiteralExpression(options)) return `options are not an object literal: ${options.getText()}`
  let reason: string | null = null
  for (const p of options.properties) {
    if (ts.isSpreadAssignment(p)) return 'options spread in: may set recursive'
    if (p.name === undefined || ts.isComputedPropertyName(p.name)) return 'computed option key: may set recursive'
    const key = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : ''
    if (key === 'recursive' && !(ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword)) {
      reason = 'recursive is not literal false'
    }
  }
  return reason
}

/** Recursive removal calls in one parsed file, keyed like ALLOW; removeTree is never matched. */
function scanRecursive(sf: ts.SourceFile, file: string): Hit[] {
  const aliases = removalAliases(sf)
  const hits: Hit[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isRemovalCallee(node.expression, aliases)) {
      const reason = recursiveReason(node.arguments)
      if (reason !== null) {
        const [first] = node.arguments
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        hits.push({ key: `${file}|${first ? first.getText(sf) : ''}`, line, text: node.getText(sf).split('\n')[0] ?? '', reason })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

/** Whether a parsed file imports the sandbox, or calls a starter of a hook server or worker daemon. */
function startsResident(sf: ts.SourceFile): boolean {
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) found = RESIDENT_IMPORT.test(node.moduleSpecifier.text)
    else if (ts.isCallExpression(node)) found = RESIDENT_CALLS.has(calleeName(node.expression))
    else if (ts.isArrayLiteralExpression(node)) found = node.elements.some((e) => ts.isStringLiteral(e) && RESIDENT_ARGS.has(e.text))
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/** Whether a file is in scope: the helpers and setup, or a file that starts a resident process. */
function inRecursiveScope(rel: string, source: string): boolean {
  if (rel === REMOVE_TREE_FILE) return false
  if (HELPER_SCOPE.test(rel)) return true
  if (!RESIDENT_TEXT.test(source)) return false
  return startsResident(ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true))
}

type Recursive = { violations: string[]; used: Set<string>; helpers: readonly string[]; residents: readonly string[] }
let recursive: Recursive | undefined

/** Scans the scope once: every bare recursive removal, and the floors that keep the scope from going empty. */
function scanRecursiveAll(): Recursive {
  if (recursive !== undefined) return recursive
  const violations: string[] = []
  const used = new Set<string>()
  const helperFiles: string[] = []
  const residentFiles: string[] = []
  for (const rel of testFiles()) {
    const source = readFileSync(path.join(ROOT, rel), 'utf8')
    if (!inRecursiveScope(rel, source)) continue
    if (HELPER_SCOPE.test(rel)) helperFiles.push(rel)
    else residentFiles.push(rel)
    for (const hit of scanRecursive(ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true), rel)) {
      if (RECURSIVE_ALLOW.has(hit.key)) used.add(hit.key)
      else violations.push(`${rel}:${hit.line} ${hit.reason}: ${hit.text}  [key ${hit.key}]`)
    }
  }
  recursive = {
    violations,
    used,
    helpers: pinnedPopulation({ what: 'tests/helpers and tests/setup files', items: helperFiles, floor: 15, mustInclude: ['tests/helpers/hook_server_sandbox.ts', 'tests/setup/build-bundle.ts'] }),
    residents: pinnedPopulation({ what: 'test files that start a hook server or worker daemon', items: residentFiles, floor: 20, mustInclude: ['tests/hook_server.serving.test.ts'] }),
  }
  return recursive
}

describe('folder removal under tests/ never depends on maxRetries', () => {
  it('finds no rmSync call with a retry option outside the allow list, and no stale allow entry', () => {
    const { violations, used } = scanAll()
    expect(violations).toEqual([])
    expect([...ALLOW.keys()].filter((key) => !used.has(key))).toEqual([])
  })

  it('scanned a plausible number of files and rmSync calls', () => {
    expect(scanAll().files).toBeGreaterThan(MIN_FILES)
    expect(scanAll().calls).toBeGreaterThan(MIN_CALLS)
  })

  it('flags a retry option written on a later line of the call', () => {
    const src = ['fs.rmSync(dir, {', '  recursive: true,', '  force: true,', '  maxRetries: 20,', '})'].join('\n')
    expect(scanRmSync(src, 'tests/x.test.ts').hits.map((h) => h.line)).toEqual([1])
  })

  it('flags a bare rmSync call with a one-line retry option', () => {
    expect(scanRmSync('rmSync(d, { force: true, maxRetries: 5, retryDelay: 50 })', 'tests/x.test.ts').hits).toHaveLength(1)
  })

  it('flags a quoted retry key, and options that come from a variable, a spread or a computed key', () => {
    const src = ["fs.rmSync(d, { 'maxRetries': 3 })", 'rmSync(d, opts)', 'fs.rmSync(d, { ...base, force: true })', 'rmSync(d, { [k]: 1 })'].join('\n')
    expect(scanRmSync(src, 'tests/x.test.ts').hits).toHaveLength(4)
  })

  it('does not flag removeTree, a plain folder removal, or a file removal with no options', () => {
    const src = ['removeTree(d)', 'fs.rmSync(d, { recursive: true, force: true })', 'fs.rmSync(file)'].join('\n')
    expect(scanRmSync(src, 'tests/x.test.ts').hits).toEqual([])
  })

  it('does not flag a retry option that only appears in a string or a comment', () => {
    const src = '// rmSync(d, { maxRetries: 9 })\nconst program = "rmSync(d, { maxRetries: 9 })"'
    expect(scanRmSync(src, 'tests/x.test.ts').hits).toEqual([])
  })
})

/** Recursive removal in tests/helpers, tests/setup and hook-server tests goes through removeTree, or a named exception. */
describe('recursive removal in a helper or a hook-server test goes through removeTree', () => {
  const recursiveHitsIn = (src: string): Hit[] => scanRecursive(ts.createSourceFile('tests/helpers/x.ts', src, ts.ScriptTarget.Latest, true), 'tests/helpers/x.ts')

  it('finds no bare recursive removal in scope, and no stale allow entry', () => {
    const { violations, used } = scanRecursiveAll()
    expect(violations).toEqual([])
    expect([...RECURSIVE_ALLOW.keys()].filter((key) => !used.has(key))).toEqual([])
  })

  it('keeps the scope populated: the sandbox and a hook-server test are in it', () => {
    const scope = scanRecursiveAll()
    expect(scope.helpers).toContain('tests/helpers/hook_server_sandbox.ts')
    expect(scope.residents).toContain('tests/hook_server.serving.test.ts')
  })

  it('flags a bare recursive call on each shape: multi-line, fs.promises, aliased import, variable alias', () => {
    const multi = ['fs.rmSync(dir, {', '  recursive: true,', '  force: true,', '})'].join('\n')
    expect(recursiveHitsIn(multi).map((h) => h.line)).toEqual([1])
    expect(recursiveHitsIn('await fs.promises.rm(dir, { recursive: true, force: true })')).toHaveLength(1)
    expect(recursiveHitsIn("import { rmSync as wipe } from 'node:fs'\nwipe(dir, { recursive: true })")).toHaveLength(1)
    expect(recursiveHitsIn('const wipe = fs.rmSync\nwipe(dir, { recursive: true })')).toHaveLength(1)
  })

  it('fails closed on options it cannot read: variable, spread, computed key, shorthand, non-literal flag, spread args', () => {
    const src = [
      'rmSync(dir, opts)',
      'rmSync(dir, { ...base })',
      "rmSync(dir, { ['recur' + 'sive']: true })",
      'rmSync(dir, { recursive })',
      'rmSync(dir, { recursive: flag })',
      'rmSync(...args)',
    ].join('\n')
    expect(recursiveHitsIn(src)).toHaveLength(6)
  })

  it('does not flag removeTree, a file removal, recursive: false, or text in a string or a comment', () => {
    const src = [
      'removeTree(dir)',
      'fs.rmSync(file, { force: true })',
      'fs.rmSync(dir, { recursive: false })',
      '// rmSync(d, { recursive: true })',
      'const s = "rm(d, { recursive: true })"',
    ].join('\n')
    expect(recursiveHitsIn(src)).toEqual([])
  })

  it('decides scope by path and by shape: helpers and setup yes, remove_tree no, a plain test no, a resident test yes', () => {
    expect(inRecursiveScope('tests/helpers/x.ts', 'x')).toBe(true)
    expect(inRecursiveScope('tests/setup/x.ts', 'x')).toBe(true)
    expect(inRecursiveScope('tests/helpers/remove_tree.ts', 'rmSync(d, { recursive: true })')).toBe(false)
    expect(inRecursiveScope('tests/plain.test.ts', "import { x } from './y.js'\nrmSync(d, { recursive: true })")).toBe(false)
    expect(inRecursiveScope('tests/a.test.ts', "import { makeSandbox } from './helpers/hook_server_sandbox.js'")).toBe(true)
    expect(inRecursiveScope('tests/b.test.ts', 'await startServer(sb)')).toBe(true)
    expect(inRecursiveScope('tests/c.test.ts', "cli(sb, ['hook-server', 'run'])")).toBe(true)
  })
})
