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
