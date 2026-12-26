/** `GENERIC_CLAUSE` is a nesting-aware type-parameter group shared by the Dart, Kotlin and Swift regex adapters. Building a pattern by concatenating an imported constant puts it out of reach of `regexp/no-super-linear-backtracking`, which only analyses a literal or a same-file const: moving these five patterns onto the shared clause dropped ten entries from `eslint-suppressions.json` without fixing a single one of them. The linter stopped looking; it did not start approving. This is the empirical backstop that replaces what the static rule can no longer see. The oracle is a WALL CLOCK, because that is the only thing that separates a clause the engine walks once from one it backtracks over: a unit test asserting the same symbols come out looks identical either way. The adapters run over whatever is in a repository being indexed, including generated and machine-mangled sources, so an unclosed or absurdly nested generic clause is ordinary input. PROVENANCE: HAND-DERIVED. The pathological shapes are built here from the clause's own alphabet (`<`, `>`, and identifier text), independently of anything in src/, and the timings are read off `Date.now()` in this file. The budget is loose -- 2 s against shapes that measure under a millisecond -- so a loaded CI runner cannot fail it; a pattern that has gone super-linear on these lengths takes minutes, not milliseconds. Calibrated by substituting a deliberately ambiguous clause (`<(?:[^>]|[^>])*>`) for the real one: the run did not return inside three minutes and was killed. Note the failure shape that produces -- V8 cannot interrupt a backtracking regex, so a regressed clause wedges the worker rather than printing a red assertion, and the budget below is only reached by a pattern slow enough to matter and still able to finish. A file in this suite that stops terminating is this guard firing. */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { ANNOTATION_ARGS } from '../../src/languages/common.js'
import { extractDart } from '../../src/languages/dart.js'
import { extractKotlin } from '../../src/languages/kotlin.js'
import { extractScala } from '../../src/languages/scala.js'
import { extractSwift } from '../../src/languages/swift.js'

const BUDGET_MS = 2000

/** Long enough that a super-linear clause cannot finish, short enough to be an ordinary source line. */
const N = 400

/** Each shape leaves the clause unterminated, which is what forces a backtracking group to try every split it has. */
const SHAPES: ReadonlyArray<readonly [string, string]> = [
  ['unclosed parameter list', '<' + 'T, '.repeat(N) + 'X'],
  ['nothing but openers', '<'.repeat(N)],
  ['unterminated nesting', '<' + 'Map<String, List<'.repeat(N) + 'int'],
  ['bounded parameters, never closed', '<' + 'T : Comparable<T>, '.repeat(N) + 'X'],
]

/** One line per adapter, each spelled so the generic clause sits where that adapter's patterns look for it. */
const LINES: ReadonlyArray<readonly [string, (clause: string) => readonly [string, string]]> = [
  ['dart typedef', (c) => [`typedef Alias${c} = int Function(int a);\n`, 'main.dart']],
  ['dart function', (c) => [`int fn${c}(int a) => 0;\n`, 'main.dart']],
  ['dart extension', (c) => [`extension Ext${c} on List<int> {}\n`, 'main.dart']],
  ['dart mixin-application class', (c) => [`class Alias${c} = Object with Mixin;\n`, 'main.dart']],
  ['kotlin typealias', (c) => [`typealias Alias${c} = Set<Int>\n`, 'main.kt']],
  ['kotlin function', (c) => [`fun ${c} name(x: Int) {}\n`, 'main.kt']],
  ['swift function', (c) => [`func name${c}(x: Int) {}\n`, 'main.swift']],
]

const EXTRACT: Record<string, (content: string, filePath: string) => unknown> = {
  '.dart': extractDart,
  '.kt': extractKotlin,
  '.scala': extractScala,
  '.swift': extractSwift,
}

describe('the shared generic clause stays linear on input no static rule is checking any more', () => {
  it.each(
    LINES.flatMap(([lineName, make]) => SHAPES.map(([shapeName, clause]) => [`${lineName} / ${shapeName}`, make(clause)] as const)),
  )('finishes %s well inside the budget', (_name, [content, filePath]) => {
    const extract = EXTRACT[filePath.slice(filePath.lastIndexOf('.'))]!
    const started = Date.now()
    extract(content, filePath)
    expect(Date.now() - started).toBeLessThan(BUDGET_MS)
  })
})

/** The annotation argument list shared by the Scala, Kotlin and Swift adapters, unclosed in each way its alternatives can fail. */
const ANNOTATION_SHAPES: ReadonlyArray<readonly [string, string]> = [
  ['unclosed argument list', '(' + 'a, '.repeat(N) + 'b'],
  ['nothing but openers', '('.repeat(N)],
  ['unterminated nested calls', '(' + 'f('.repeat(N) + 'x'],
  ['unterminated plain strings', '(' + '"ab" "cd'.repeat(N)],
  ['unterminated triple quotes', '("""' + 'a'.repeat(N)],
]

const ANNOTATION_LINES: ReadonlyArray<readonly [string, (args: string) => readonly [string, string]]> = [
  ['scala annotation', (a) => [`@A${a} def f(x: Int) = x\n`, 'main.scala']],
  ['kotlin annotation', (a) => [`@A${a} fun f(x: Int) {}\n`, 'main.kt']],
  ['swift attribute', (a) => [`@A${a} func f(x: Int) {}\n`, 'main.swift']],
]

describe('the shared annotation argument list stays linear on an unclosed argument list', () => {
  it.each(
    ANNOTATION_LINES.flatMap(([lineName, make]) => ANNOTATION_SHAPES.map(([shapeName, args]) => [`${lineName} / ${shapeName}`, make(args)] as const)),
  )('finishes %s well inside the budget', (_name, [content, filePath]) => {
    const extract = EXTRACT[filePath.slice(filePath.lastIndexOf('.'))]!
    const started = Date.now()
    extract(content, filePath)
    expect(Date.now() - started).toBeLessThan(BUDGET_MS)
  })
})

/** Leading-annotation prefix of each adapter that reads the shared argument list, copied from its source (kotlin.ts:30, swift.ts:40, scala.ts MODS). */
const LEADING_PREFIX: ReadonlyArray<readonly [string, (args: string) => string]> = [
  ['kotlin', (a) => '^\\s*(?:@[A-Za-z_][A-Za-z0-9_.]*(?::[A-Za-z_][A-Za-z0-9_]*)?' + a + '?\\s+)+'],
  ['swift', (a) => '^\\s*(?:@[A-Za-z_][A-Za-z0-9_.]*' + a + '?\\s+)+'],
  ['scala', (a) => '^\\s*(?:(?:@[A-Za-z_][\\w.]*' + a + '?|implicit|lazy)\\s+)*def\\s+'],
]

/** Repository root, the working directory of every child below. */
const ROOT = fileURLToPath(new URL('../../', import.meta.url))

/** Outer limit on one child, not a measurement: a linear match on these inputs ends in milliseconds, so a child still running here is a hang. */
const CHILD_LIMIT_MS = 15_000

/** Reads a pattern and an input from stdin, runs the match once, and prints `done` only when it returns. */
const CHILD_SCRIPT = `
let input = ''
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  const { source, text } = JSON.parse(input)
  new RegExp(source).test(text)
  process.stdout.write('done\\n')
})
`

/** The input goes by stdin: 20000 quotes in argv would exceed the Windows command-line limit. */
function matchInChild(source: string, text: string): { status: number | null; signal: string | null; stdout: string } {
  const run = spawnSync(process.execPath, ['--eval', CHILD_SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    input: JSON.stringify({ source, text }),
    timeout: CHILD_LIMIT_MS,
  })
  return { status: run.status, signal: run.signal, stdout: run.stdout }
}

/** An unclosed argument list of quotes, or of `"""a` groups, at the sizes that hung the shared pattern. */
const ANNOTATION_GROWTH: ReadonlyArray<readonly [string, string]> = [
  ['200 quotes, never closed', '(' + '"'.repeat(200)],
  ['2000 quotes, never closed', '(' + '"'.repeat(2000)],
  ['20000 quotes, never closed', '(' + '"'.repeat(20000)],
  ['200 triple-quote groups, never closed', '(' + '"""a'.repeat(200)],
  ['2000 triple-quote groups, never closed', '(' + '"""a'.repeat(2000)],
  ['20000 triple-quote groups, never closed', '(' + '"""a'.repeat(20000)],
]

/** No `)` follows the open list, so nothing closes it and every split of the quotes is tried before the match fails. */
describe('an unclosed annotation argument list of quotes ends at once in each adapter', () => {
  it.each(
    LEADING_PREFIX.flatMap(([lang, prefix]) => ANNOTATION_GROWTH.map(([shapeName, args]) => [`${lang} / ${shapeName}`, prefix(ANNOTATION_ARGS), '@A' + args + ' def f = 1'] as const)),
  )('ends %s', (_name, source, text) => {
    const run = matchInChild(source, text)
    expect({ status: run.status, signal: run.signal, stdout: run.stdout }).toEqual({ status: 0, signal: null, stdout: 'done\n' })
  })
})
