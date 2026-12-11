// Ruling 165: timed spawnSync not reading .error/.signal is an offender. Blind: spreads, variables, wrappers.
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const TESTS = path.join(REPO, 'tests')
const ALLOWLIST = path.join(HERE, 'spawn_sync_results_checked.allowlist.txt')
// Row count when this guard landed. A row added to get past the guard pushes the count above it.
const ALLOWLIST_CEILING = 86
const RESULT_FIELDS: ReadonlySet<string> = new Set(['error', 'signal'])

const repoPath = (abs: string): string => path.relative(REPO, abs).split(path.sep).join('/')

function testFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...testFiles(full))
    else if (entry.name.endsWith('.test.ts')) out.push(repoPath(full))
  }
  return out
}

function isTimeoutKey(prop: ts.ObjectLiteralElementLike): boolean {
  if (ts.isSpreadAssignment(prop)) return false
  if (ts.isShorthandPropertyAssignment(prop)) return prop.name.text === 'timeout'
  // A computed key the scanner cannot read counts as a timeout: an unknown key fails closed.
  if (ts.isComputedPropertyName(prop.name)) return !ts.isStringLiteralLike(prop.name.expression) || prop.name.expression.text === 'timeout'
  return prop.name.text === 'timeout'
}

function hasTimeout(arg: ts.Expression): boolean {
  return ts.isObjectLiteralExpression(arg) && arg.properties.some(isTimeoutKey)
}

function isSpawnSyncCallee(callee: ts.Expression, names: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(callee)) return names.has(callee.text)
  if (ts.isPropertyAccessExpression(callee)) {
    // `spawnSync.call(...)` and `spawnSync.apply(...)` reach the same spawn through the callee's own name.
    if (callee.name.text === 'call' || callee.name.text === 'apply') return isSpawnSyncCallee(callee.expression, names)
    return callee.name.text === 'spawnSync'
  }
  return ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) && callee.argumentExpression.text === 'spawnSync'
}

/** Whether a file has a timed spawnSync call whose result never reads .error or .signal. */
function offends(text: string): boolean {
  // A file without the name holds no call to it, so the parse is skipped for the bulk of the tree.
  if (!text.includes('spawnSync')) return false
  const sf = ts.createSourceFile('test.ts', text, ts.ScriptTarget.Latest, true)
  const names = new Set<string>(['spawnSync'])
  const calls: ts.CallExpression[] = []
  let readsResult = false
  const visit = (node: ts.Node): void => {
    // An import under another name (`spawnSync as run`) is the same spawn.
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'spawnSync') names.add(node.name.text)
    if (ts.isCallExpression(node)) calls.push(node)
    // `console.error` is logging, not a read of a spawn result.
    if (ts.isPropertyAccessExpression(node) && RESULT_FIELDS.has(node.name.text)) {
      if (!(ts.isIdentifier(node.expression) && node.expression.text === 'console')) readsResult = true
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (readsResult) return false
  return calls.some((call) => isSpawnSyncCallee(call.expression, names) && call.arguments.some(hasTimeout))
}

// HAND-DERIVED: each case is written from the rule in the header above, not read off offends().
const CASES: ReadonlyArray<readonly [string, string, boolean]> = [
  ['a timed call that never reads the result', "spawnSync('ls', [], { timeout: 500 })", true],
  ['a timed call with the timeout as shorthand', 'const timeout = 5\nspawnSync(\'ls\', [], { timeout })', true],
  ['a timeout under a string key', "spawnSync('ls', [], { 'timeout': 5 })", true],
  ['a computed key the scanner cannot read', "const k = 'timeout'\nspawnSync('ls', [], { [k]: 5 })", true],
  ['an alias of spawnSync keeps its timeout', "import { spawnSync as run } from 'node:child_process'\nrun('ls', [], { timeout: 5 })", true],
  ['a member call with a timeout', "cp.spawnSync('ls', [], { timeout: 5 })", true],
  ['an element access by name with a timeout', "cp['spawnSync']('ls', [], { timeout: 5 })", true],
  ['a .call through the name keeps its timeout', "spawnSync.call(null, 'ls', [], { timeout: 5 })", true],
  ['a timed call that reads only .status', "const r = spawnSync('ls', [], { timeout: 5 }); expect(r.status).toBe(0)", true],
  ['console.error does not count as a read', "console.error('x'); spawnSync('ls', [], { timeout: 5 })", true],
  ['a timed call that reads .error', "const r = spawnSync('ls', [], { timeout: 5 }); expect(r.error).toBeUndefined()", false],
  ['a timed call that reads .signal', "const r = spawnSync('ls', [], { timeout: 5 }); expect(r.signal).toBeNull()", false],
  ['an untimed call is clean', "spawnSync('ls', [])", false],
  ['a commented call is not a call', "// spawnSync('ls', [], { timeout: 5 })\nexpect(1).toBe(1)", false],
  ['a name inside a string is not a call', 'const s = "spawnSync(\'ls\', [], { timeout: 5 })"', false],
]

/** The offending test files, each read once; the pinned population fails an empty enumeration. */
function scanTests(): string[] {
  const population = pinnedPopulation({
    what: 'tests/**/*.test.ts files',
    items: testFiles(TESTS),
    floor: 1500,
    mustInclude: ['tests/graph_commands.test.ts'],
  })
  return population.filter((rel) => offends(readFileSync(path.join(REPO, rel), 'utf8'))).sort()
}

function readAllowlist(): string[] {
  return readFileSync(ALLOWLIST, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

describe('a timed spawnSync result is read for .error or .signal', () => {
  const offenders = scanTests()
  const listed = readAllowlist()

  it.each(CASES)('classifies %s', (_name, text, expected) => {
    expect(offends(text)).toBe(expected)
  })

  it('fails on an offender that is not on the allowlist', () => {
    const unlisted = offenders.filter((rel) => !listed.includes(rel))
    expect(unlisted, 'unlisted offender(s): read .error or .signal in the file, or remove the timeout; do not add a row').toEqual([])
  })

  it('fails on an allowlist row that no longer offends or no longer exists', () => {
    const stale = listed.filter((rel) => !offenders.includes(rel))
    expect(stale, 'stale allowlist row(s): the file no longer offends or no longer exists; delete the row').toEqual([])
  })

  it('keeps the allowlist at or under its ceiling, so it can only shrink', () => {
    expect(
      listed.length,
      `allowlist has ${listed.length} rows, above the ${ALLOWLIST_CEILING} it may not exceed`,
    ).toBeLessThanOrEqual(ALLOWLIST_CEILING)
  })
})
