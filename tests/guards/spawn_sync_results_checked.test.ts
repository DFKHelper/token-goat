// Ruling 169: a timed spawnSync is an offender unless its call carries a spawn-result-checked annotation.
import { spawnSync } from 'node:child_process'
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
// The allowlist may not grow past its row count on this ref, so it can only shrink.
const BASE_REF = 'origin/main'
// Bounds every git call here, so a hung git fails the test instead of hanging the run.
const GIT_TIMEOUT_MS = 60_000
// The annotation counts only with a non-empty reason, on the call's first line or the line above.
const ANNOTATION = /\/\/\s*spawn-result-checked:\s*\S/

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

/** The normalized first line of each timed spawnSync call in text that carries no annotation. */
function unannotatedSites(text: string): string[] {
  // A file without the name holds no call to it, so the parse is skipped for the bulk of the tree.
  if (!text.includes('spawnSync')) return []
  const sf = ts.createSourceFile('test.ts', text, ts.ScriptTarget.Latest, true)
  const lines = text.split(/\r\n|\r|\n/)
  const names = new Set<string>(['spawnSync'])
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    // An import under another name (`spawnSync as run`) is the same spawn.
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'spawnSync') names.add(node.name.text)
    if (ts.isCallExpression(node)) calls.push(node)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  const sites: string[] = []
  for (const call of calls) {
    if (!isSpawnSyncCallee(call.expression, names) || !call.arguments.some(hasTimeout)) continue
    const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line
    if (ANNOTATION.test(lines[line] ?? '') || ANNOTATION.test(lines[line - 1] ?? '')) continue
    sites.push((lines[line] ?? '').trim().replace(/\s+/g, ' '))
  }
  return sites
}

// HAND-DERIVED: each case is written from the rule in the header above, not read off unannotatedSites().
const CASES: ReadonlyArray<readonly [string, string, boolean]> = [
  ['a timed call with no annotation is an offender', "spawnSync('ls', [], { timeout: 500 })", true],
  ['a timed call with the timeout as shorthand', 'const timeout = 5\nspawnSync(\'ls\', [], { timeout })', true],
  ['a timeout under a string key', "spawnSync('ls', [], { 'timeout': 5 })", true],
  ['a computed key the scanner cannot read', "const k = 'timeout'\nspawnSync('ls', [], { [k]: 5 })", true],
  ['an alias of spawnSync keeps its timeout', "import { spawnSync as run } from 'node:child_process'\nrun('ls', [], { timeout: 5 })", true],
  ['a member call with a timeout', "cp.spawnSync('ls', [], { timeout: 5 })", true],
  ['an element access by name with a timeout', "cp['spawnSync']('ls', [], { timeout: 5 })", true],
  ['a .call through the name keeps its timeout', "spawnSync.call(null, 'ls', [], { timeout: 5 })", true],
  ['a timed call that reads .error is still an offender', "const r = spawnSync('ls', [], { timeout: 5 }); expect(r.error).toBeUndefined()", true],
  ['a timed result destructured for .error is still an offender', "const { error } = spawnSync('ls', [], { timeout: 5 })", true],
  ['timed call with the annotation passes', "const r = spawnSync('ls', [], { timeout: 5 }) // spawn-result-checked: status is asserted below", false],
  ['timed call with the annotation on the line above passes', "// spawn-result-checked: status is asserted below\nconst r = spawnSync('ls', [], { timeout: 5 })", false],
  ['an annotation with no reason does not pass', "// spawn-result-checked:\nspawnSync('ls', [], { timeout: 5 })", true],
  ['an annotation two lines up does not pass', "// spawn-result-checked: reason\nconst x = 1\nspawnSync('ls', [], { timeout: 5 })", true],
  ['an untimed call is clean', "spawnSync('ls', [])", false],
  ['a commented call is not a call', "// spawnSync('ls', [], { timeout: 5 })\nexpect(1).toBe(1)", false],
  ['a name inside a string is not a call', 'const s = "spawnSync(\'ls\', [], { timeout: 5 })"', false],
]

/** Offending site rows (path, tab, normalized line) in the test tree; pinnedPopulation guards its size. */
function scanTests(): string[] {
  const population = pinnedPopulation({
    what: 'tests/**/*.test.ts files',
    items: testFiles(TESTS),
    floor: 1500,
    mustInclude: ['tests/graph_commands.test.ts'],
  })
  const rows: string[] = []
  for (const rel of population) {
    for (const site of unannotatedSites(readFileSync(path.join(REPO, rel), 'utf8'))) rows.push(`${rel}\t${site}`)
  }
  return rows.sort()
}

function allowlistRows(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

function readAllowlist(): string[] {
  return allowlistRows(readFileSync(ALLOWLIST, 'utf8'))
}

/** The rows in `from` that `against` does not account for, one row per occurrence. */
function surplus(from: readonly string[], against: readonly string[]): string[] {
  const budget = new Map<string, number>()
  for (const row of against) budget.set(row, (budget.get(row) ?? 0) + 1)
  const extra: string[] = []
  for (const row of from) {
    const left = budget.get(row) ?? 0
    if (left > 0) budget.set(row, left - 1)
    else extra.push(row)
  }
  return extra
}

interface GitResult {
  readonly status: number
  readonly stdout: string
}

function gitOrThrow(args: readonly string[], cwd: string = REPO): GitResult {
  // spawn-result-checked: a spawn error, a signal or a null status throws here, before stdout is read
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS })
  if (r.error !== undefined || r.signal !== null || r.status === null) {
    throw new Error(`git ${args.join(' ')} did not exit normally: ${r.error?.message ?? r.signal ?? 'no status'}`)
  }
  return { status: r.status, stdout: r.stdout }
}

/** Allowlist row count on ref; null when the ref or the file is absent; any other git failure throws. */
function baseRowCount(ref: string, cwd: string = REPO): number | null {
  const rel = repoPath(ALLOWLIST)
  const probe = gitOrThrow(['rev-parse', '--verify', '--quiet', ref], cwd)
  // Under --quiet, status 1 is the one non-error answer: the ref is absent, so there is no base to compare.
  if (probe.status === 1) {
    console.log(`[spawn-result-checked] ${ref} is absent: no base row count to compare`)
    return null
  }
  if (probe.status !== 0) throw new Error(`git rev-parse --verify --quiet ${ref} exited ${probe.status}`)
  const listing = gitOrThrow(['ls-tree', ref, '--', rel], cwd)
  if (listing.status !== 0) throw new Error(`git ls-tree ${ref} -- ${rel} exited ${listing.status}`)
  if (listing.stdout.trim() === '') {
    console.log(`[spawn-result-checked] ${rel} is absent on ${ref}: no base row count to compare`)
    return null
  }
  const shown = gitOrThrow(['show', `${ref}:${rel}`], cwd)
  if (shown.status !== 0) throw new Error(`git show ${ref}:${rel} exited ${shown.status}`)
  return allowlistRows(shown.stdout).length
}

describe('a timed spawnSync call is annotated or listed', () => {
  const offenders = scanTests()
  const listed = readAllowlist()

  it.each(CASES)('classifies %s', (_name, text, expected) => {
    expect(unannotatedSites(text).length > 0).toBe(expected)
  })

  it('fails on an offender that is not on the allowlist', () => {
    expect(surplus(offenders, listed), 'unlisted offender(s): annotate the call after checking its result, or remove the timeout; do not add a row').toEqual([])
  })

  it('fails on an allowlist row that no longer offends or no longer exists', () => {
    expect(surplus(listed, offenders), 'stale allowlist row(s): the site is annotated, changed or gone; delete the row').toEqual([])
  })

  it('fails rather than skips when git cannot run on the base ref', () => {
    expect(() => baseRowCount(BASE_REF, path.join(HERE, 'no-such-dir'))).toThrow('did not exit normally')
  })

  const base = baseRowCount(BASE_REF)
  it.skipIf(base === null)(`keeps the allowlist at or under its base row count on ${BASE_REF}, so it can only shrink`, () => {
    expect(listed.length, `allowlist has ${listed.length} rows, above the ${base} it has on ${BASE_REF}`).toBeLessThanOrEqual(base ?? Number.POSITIVE_INFINITY)
  })
})
