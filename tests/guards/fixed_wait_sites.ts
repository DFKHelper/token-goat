/** Scanner for the fixed-wait guard: finds every place test code waits a fixed time or retries, by walking the TypeScript syntax tree so a string or template that holds a child script's source is never mistaken for test code. */
import ts from 'typescript'

export type WaitKind = 'timer' | 'sleep' | 'retry'

/** What surrounds a site: no loop, a recursive function, a loop with no exit condition, a loop whose condition is only a clock comparison, or a loop whose condition names something else (an event, a count, a collection). */
export type LoopShape = 'none' | 'recursive' | 'open' | 'clock' | 'other'

export interface WaitSite {
  /** `<file>::<enclosing function or test title>::<call text>#<ordinal among identical call texts there>`: a site is named by what it is and where it sits, so adding or removing a different site, or renaming an unrelated test, moves nobody's reason. */
  readonly key: string
  readonly kind: WaitKind
  readonly line: number
  /** The first line of the flagged call or property, for a failure message. */
  readonly text: string
  /** The numeric delay, when the site has one (a retry has none). */
  readonly delayMs: number | undefined
  readonly loop: LoopShape
  /** Whether the nearest loop's body can leave it other than by its condition (a break, return or throw). */
  readonly loopHasExit: boolean
  /** The enclosing named function, or `it(title)` for a test body, or `<module>`. */
  readonly enclosing: string
  /** The titles of every test and suite callback around the site, outermost first. */
  readonly titles: readonly string[]
  /** The name the flagged call is reached by (`sleep`, `setTimeout`, `wait`), null for a retry option. */
  readonly callee: string | null
  /** Whether the function a timer call receives rejects, throws, kills, clears an interval or settles a promise with a value, which is how a failure-path deadline ends a hang. */
  readonly timerCallbackSettles: boolean
  /** Whether the site sits in the arguments of `Promise.race` / `Promise.any`, so another promise can win before the wait ends. */
  readonly raced: boolean
}

const TIMER_NAMES = new Set(['setTimeout', 'setInterval'])
const TIMER_MODULES = new Set(['node:timers', 'timers', 'node:timers/promises', 'timers/promises'])
/** `sleep(50)`, `delay(50)`, `wait(50)`, `realDelay(50)` and their `Ms` / `Sync` spellings: a helper that waits a number it was handed. */
const SLEEP_NAME = /(sleep|delay|wait)(ms|sync)?$/i
/** Calls whose callback is a test body or a hook, so the call's title names the enclosing scope. */
const TEST_CALLS = new Set(['it', 'test', 'describe', 'suite', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll'])

function scriptKind(fileName: string): ts.ScriptKind {
  return /\.(c|m)?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS
}

function unwrap(node: ts.Expression): ts.Expression {
  let cur = node
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

/** The name a call's callee is reached by: `sleep` for `sleep(1)`, `setTimeout` for `timers.setTimeout(...)` and for `timers['setTimeout'](...)`. */
function calleeName(call: ts.CallExpression): string | null {
  const callee = unwrap(call.expression)
  if (ts.isIdentifier(callee)) return callee.text
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) return callee.argumentExpression.text
  return null
}

/** The leftmost identifier of a call chain, so `it.skipIf(x)('t', fn)` and `test.concurrent.each(rows)('t', fn)` both resolve to `it` / `test`. */
function baseIdentifier(expr: ts.Expression): string | null {
  let cur = unwrap(expr)
  for (;;) {
    if (ts.isCallExpression(cur)) cur = unwrap(cur.expression)
    else if (ts.isPropertyAccessExpression(cur)) cur = unwrap(cur.expression)
    else break
  }
  return ts.isIdentifier(cur) ? cur.text : null
}

/** Numeric value of an expression built only from literals, arithmetic and `const` names already resolved in `consts`; undefined for anything else. */
function numericValue(expr: ts.Expression, consts: ReadonlyMap<string, number>): number | undefined {
  const node = unwrap(expr)
  if (ts.isNumericLiteral(node)) return Number(node.text.replace(/_/g, ''))
  if (ts.isIdentifier(node)) return consts.get(node.text)
  if (ts.isPrefixUnaryExpression(node)) {
    const v = numericValue(node.operand, consts)
    if (v === undefined) return undefined
    if (node.operator === ts.SyntaxKind.MinusToken) return -v
    if (node.operator === ts.SyntaxKind.PlusToken) return v
    return undefined
  }
  if (ts.isBinaryExpression(node)) {
    const l = numericValue(node.left, consts)
    const r = numericValue(node.right, consts)
    if (l === undefined || r === undefined) return undefined
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        return l + r
      case ts.SyntaxKind.MinusToken:
        return l - r
      case ts.SyntaxKind.AsteriskToken:
        return l * r
      case ts.SyntaxKind.SlashToken:
        return l / r
      case ts.SyntaxKind.PercentToken:
        return l % r
      case ts.SyntaxKind.AsteriskAsteriskToken:
        return l ** r
      default:
        return undefined
    }
  }
  return undefined
}

/** Every `const NAME = <numeric expression>` in the file, resolved to its value. Scope is ignored on purpose: a shadowing parameter of the same name reads as the const, which over-flags rather than misses. */
function numericConsts(sf: ts.SourceFile): Map<string, number> {
  const consts = new Map<string, number>()
  const decls: ts.VariableDeclaration[] = []
  const collect = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      node.parent.flags & ts.NodeFlags.Const
    ) {
      decls.push(node)
    }
    ts.forEachChild(node, collect)
  }
  collect(sf)
  // A const may name an earlier-or-later const: iterate until a pass adds nothing.
  for (let changed = true; changed; ) {
    changed = false
    for (const d of decls) {
      const name = (d.name as ts.Identifier).text
      if (consts.has(name) || d.initializer === undefined) continue
      const v = numericValue(d.initializer, consts)
      if (v !== undefined) {
        consts.set(name, v)
        changed = true
      }
    }
  }
  return consts
}

/** Names a timer is reachable by beyond its own: `import { setTimeout as pause } from 'node:timers/promises'`, `const nap = promisify(setTimeout)`, `const { setTimeout: nap } = timers`, `const nap = setTimeout`. */
function timerAliases(sf: ts.SourceFile): Set<string> {
  const names = new Set(TIMER_NAMES)
  const isTimerRef = (expr: ts.Expression): boolean => {
    const e = unwrap(expr)
    if (ts.isIdentifier(e)) return names.has(e.text)
    if (ts.isPropertyAccessExpression(e)) return TIMER_NAMES.has(e.name.text)
    if (ts.isCallExpression(e) && calleeName(e) === 'promisify') return e.arguments.length > 0 && isTimerRef(e.arguments[0] as ts.Expression)
    return false
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && TIMER_MODULES.has(node.moduleSpecifier.text)) {
      const bindings = node.importClause?.namedBindings
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (TIMER_NAMES.has((el.propertyName ?? el.name).text)) names.add(el.name.text)
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      if (ts.isIdentifier(node.name) && isTimerRef(node.initializer)) names.add(node.name.text)
      if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const source = el.propertyName ?? el.name
          if (ts.isIdentifier(el.name) && ts.isIdentifier(source) && TIMER_NAMES.has(source.text)) names.add(el.name.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

function functionName(fn: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name !== undefined) return fn.name.getText()
  const parent = fn.parent
  if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && parent !== undefined) {
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
    if (ts.isPropertyAssignment(parent)) return parent.name.getText()
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return parent.left.getText()
    if (ts.isFunctionExpression(fn) && fn.name !== undefined) return fn.name.text
  }
  return null
}

/** The first argument of a test call when it is a plain string: the title that names a test body. */
function testTitle(call: ts.CallExpression): string | null {
  const first = call.arguments[0]
  if (first !== undefined && ts.isStringLiteralLike(first)) return first.text.replace(/\s+/g, ' ').trim()
  return null
}

/** The titles of every `it` / `describe`-style callback around `node`, outermost first. */
function testTitles(node: ts.Node): string[] {
  const titles: string[] = []
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (!isTestCallback(cur)) continue
    const title = testTitle(cur.parent as ts.CallExpression)
    if (title !== null) titles.unshift(title)
  }
  return titles
}

/** The nearest named function around `node`, else the nearest test/hook callback by its title, else `<module>`. */
function enclosingName(node: ts.Node): string {
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (!ts.isFunctionLike(cur)) continue
    const named = functionName(cur)
    if (named !== null) return named
    const call = cur.parent
    if (call !== undefined && ts.isCallExpression(call) && call.arguments.includes(cur as ts.Expression)) {
      const base = baseIdentifier(call.expression)
      if (base !== null && TEST_CALLS.has(base)) return `${base}(${testTitle(call) ?? ''})`
    }
  }
  return '<module>'
}

function propertyKeyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text
  return null
}

const CLOCK_READ = /^(Date\.now|performance\.now|process\.hrtime(\.bigint)?)$/

/** Whether `node` reads the clock, directly or through a name the file initialised from a clock read. */
function readsClock(node: ts.Node, clockNames: ReadonlySet<string>): boolean {
  let found = false
  const walk = (n: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(n) && CLOCK_READ.test(n.expression.getText())) found = true
    else if (ts.isNewExpression(n) && n.expression.getText() === 'Date') found = true
    else if (ts.isIdentifier(n) && clockNames.has(n.text)) found = true
    else ts.forEachChild(n, walk)
  }
  walk(node)
  return found
}

/** Whether `expr` is built only from numbers, names, arithmetic and `Math` calls (`ok`), and whether a clock read or clock name is among them (`clock`). */
function clockArithmetic(expr: ts.Expression, names: ReadonlySet<string>): { ok: boolean; clock: boolean } {
  const x = unwrap(expr)
  if (ts.isNumericLiteral(x)) return { ok: true, clock: false }
  if (ts.isIdentifier(x)) return { ok: true, clock: names.has(x.text) }
  if (readsClock(x, new Set()) && (ts.isCallExpression(x) || ts.isNewExpression(x))) return { ok: true, clock: true }
  if (ts.isBinaryExpression(x) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken].includes(x.operatorToken.kind)) {
    const left = clockArithmetic(x.left, names)
    const right = clockArithmetic(x.right, names)
    return { ok: left.ok && right.ok, clock: left.clock || right.clock }
  }
  if (ts.isCallExpression(x) && x.expression.getText().startsWith('Math.')) {
    const args = x.arguments.map((a) => clockArithmetic(a, names))
    return { ok: args.every((a) => a.ok), clock: args.some((a) => a.clock) }
  }
  return { ok: false, clock: false }
}

/** Names the file sets to a clock value (`const start = Date.now()`, `const deadline = start + 5000`), found in two passes so a name built from another clock name counts. Only plain arithmetic propagates: a name whose initialiser merely mentions a clock name (a spawned child, a function) is not a clock. */
function clockNamesOf(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (let pass = 0; pass < 2; pass++) {
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
        const value = clockArithmetic(node.initializer, names)
        if (value.ok && value.clock) names.add(node.name.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return names
}

/** The terms of a loop condition: `a && !b` is `a` and `b`. */
function conditionTerms(expr: ts.Expression): ts.Expression[] {
  const x = unwrap(expr)
  if (ts.isBinaryExpression(x) && (x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    return [...conditionTerms(x.left), ...conditionTerms(x.right)]
  }
  if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken) return conditionTerms(x.operand)
  return [x]
}

function loopCondition(loop: ts.IterationStatement): ts.Expression | null | undefined {
  if (ts.isWhileStatement(loop) || ts.isDoStatement(loop)) return loop.expression
  if (ts.isForStatement(loop)) return loop.condition ?? null
  return undefined
}

function loopShape(loop: ts.IterationStatement, clockNames: ReadonlySet<string>): LoopShape {
  const cond = loopCondition(loop)
  if (cond === undefined) return 'other'
  if (cond === null || unwrap(cond).kind === ts.SyntaxKind.TrueKeyword) return 'open'
  return conditionTerms(cond).every((term) => readsClock(term, clockNames)) ? 'clock' : 'other'
}

/** Whether a statement list can leave its loop by something other than the loop condition. */
function hasExit(body: ts.Node): boolean {
  let found = false
  const walk = (n: ts.Node): void => {
    if (found) return
    if (ts.isBreakStatement(n) || ts.isReturnStatement(n) || ts.isThrowStatement(n)) found = true
    else if (!ts.isFunctionLike(n)) ts.forEachChild(n, walk)
  }
  ts.forEachChild(body, walk)
  return found
}

/** Whether `fn` mentions `name` anywhere but its own declaration, which makes it call itself or hand itself to a timer again. */
function mentionsItself(fn: ts.Node, name: string): boolean {
  let found = false
  const walk = (n: ts.Node): void => {
    if (found) return
    if (ts.isIdentifier(n) && n.text === name && n.parent !== fn) found = true
    else ts.forEachChild(n, walk)
  }
  ts.forEachChild(fn, walk)
  return found
}

/** Whether `fn` is the callback of an `it` / `beforeEach` / `describe`-style call. */
function isTestCallback(fn: ts.Node): boolean {
  const call = fn.parent
  return call !== undefined && ts.isCallExpression(call) && call.arguments.includes(fn as ts.Expression) && TEST_CALLS.has(baseIdentifier(call.expression) ?? '')
}

/** The loop a site sits in, looking through inline callbacks (`await new Promise(r => setTimeout(r, 50))`) but stopping at the named function or test body that holds the site; a named function that calls itself is a recursive retry. */
function surroundingLoop(node: ts.Node, clockNames: ReadonlySet<string>): { loop: LoopShape; hasExit: boolean } {
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isIterationStatement(cur, false)) return { loop: loopShape(cur, clockNames), hasExit: hasExit(cur.statement) }
    if (!ts.isFunctionLike(cur)) continue
    const named = functionName(cur)
    if (named !== null || isTestCallback(cur)) return { loop: named !== null && mentionsItself(cur, named) ? 'recursive' : 'none', hasExit: true }
  }
  return { loop: 'none', hasExit: false }
}

const ENDING_CALLS = new Set(['reject', 'kill', 'exit', 'abort', 'destroy', 'terminate', 'clearInterval'])
const SETTLING_CALLS = new Set(['resolve', 'settle', 'fail'])

/** The function a timer call receives, when it is written inline. */
function timerCallback(call: ts.CallExpression): ts.Node | null {
  const first = call.arguments[0]
  if (first === undefined) return null
  const fn = unwrap(first)
  return ts.isFunctionLike(fn) ? fn : null
}

/** Whether that function rejects, throws, kills, clears an interval or settles a promise with a value (`resolve('hung')`; a bare `resolve()` is a plain sleep). */
function callbackSettles(call: ts.CallExpression): boolean {
  const fn = timerCallback(call)
  if (fn === null) return false
  let found = false
  const walk = (n: ts.Node): void => {
    if (found) return
    if (ts.isThrowStatement(n)) found = true
    else if (ts.isCallExpression(n) && ENDING_CALLS.has(calleeName(n) ?? '')) found = true
    else if (ts.isCallExpression(n) && SETTLING_CALLS.has(calleeName(n) ?? '') && n.arguments.length > 0) found = true
    else ts.forEachChild(n, walk)
  }
  ts.forEachChild(fn, walk)
  return found
}

/** Whether `node` is inside the arguments of a `Promise.race` / `Promise.any` call, looking through inline callbacks and stopping at the named function or test body. */
function isRaced(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isCallExpression(cur) && /^Promise\.(race|any)$/.test(cur.expression.getText())) return true
    if (ts.isFunctionLike(cur) && (functionName(cur) !== null || isTestCallback(cur))) return false
  }
  return false
}

/** Whether a setInterval call's inline callback clears the interval, which makes the interval a poll that ends on its own condition. */
function isSelfClearingInterval(call: ts.CallExpression): boolean {
  const fn = timerCallback(call)
  if (fn === null || call.expression.getText().split('.').pop() !== 'setInterval') return false
  let found = false
  const walk = (n: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(n) && calleeName(n) === 'clearInterval') found = true
    else ts.forEachChild(n, walk)
  }
  ts.forEachChild(fn, walk)
  return found
}

/** How much of a flagged call's text goes into its key; the ordinal separates two calls that share this much. */
const KEY_TEXT_LIMIT = 80

/** Every spelling the scan can flag contains one of these words, so a file without any of them is skipped before it is parsed. */
const WORTH_PARSING = /setTimeout|setInterval|sleep|delay|wait|retry|Atomics/i

/** Keys the scan found that the baseline does not list (new sites), and baseline keys the scan no longer finds (fixed or moved sites). */
export function diffAgainstBaseline(found: readonly string[], baseline: Readonly<Record<string, string>>): { added: string[]; stale: string[] } {
  const known = new Set(Object.keys(baseline))
  const seen = new Set(found)
  return { added: found.filter((k) => !known.has(k)), stale: [...known].filter((k) => !seen.has(k)) }
}

/** Every fixed wait and retry in one source text. `fileName` is the repo-relative path, used in keys and to choose the script kind. */
export function collectFixedWaits(source: string, fileName: string): WaitSite[] {
  if (!WORTH_PARSING.test(source)) return []
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName))
  const consts = numericConsts(sf)
  const timers = timerAliases(sf)
  const clockNames = clockNamesOf(sf)
  const ordinals = new Map<string, number>()
  const sites: WaitSite[] = []

  const add = (node: ts.Node, kind: WaitKind, delay: ts.Expression | undefined): void => {
    const enclosing = enclosingName(node)
    const base = `${fileName}::${enclosing}::${node.getText(sf).replace(/\s+/g, ' ').slice(0, KEY_TEXT_LIMIT)}`
    const next = (ordinals.get(base) ?? 0) + 1
    ordinals.set(base, next)
    const firstLine = node.getText(sf).split('\n')[0] ?? ''
    const call = ts.isCallExpression(node) ? node : null
    const around = call !== null && isSelfClearingInterval(call) ? { loop: 'other' as const, hasExit: true } : surroundingLoop(node, clockNames)
    sites.push({
      key: `${base}#${next}`,
      kind,
      line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      text: firstLine.trim(),
      delayMs: delay === undefined ? undefined : numericValue(delay, consts),
      loop: around.loop,
      loopHasExit: around.hasExit,
      enclosing,
      titles: testTitles(node),
      callee: call === null ? null : calleeName(call),
      timerCallbackSettles: kind === 'timer' && call !== null && callbackSettles(call),
      raced: isRaced(node),
    })
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (name !== null) {
        if (timers.has(name)) {
          // `setTimeout(cb, ms)` puts the delay second, the promisified `setTimeout(ms, value)` first; either numeric argument is a fixed wait.
          const delay = node.arguments.slice(0, 2).find((a) => numericValue(a, consts) !== undefined)
          if (delay !== undefined) add(node, 'timer', delay)
        } else if (name === 'wait' && ts.isPropertyAccessExpression(unwrap(node.expression)) && baseIdentifier(node.expression) === 'Atomics') {
          // `Atomics.wait(view, index, value, timeoutMs)` is a blocking sleep when nothing ever notifies it.
          const timeout = node.arguments[3]
          if (timeout !== undefined && numericValue(timeout, consts) !== undefined) add(node, 'sleep', timeout)
        } else if (SLEEP_NAME.test(name)) {
          const first = node.arguments[0]
          if (first !== undefined && numericValue(first, consts) !== undefined) add(node, 'sleep', first)
        } else if (name === 'retry' && ts.isPropertyAccessExpression(unwrap(node.expression))) {
          add(node, 'retry', undefined)
        }
      }
    } else if (ts.isPropertyAssignment(node)) {
      if (propertyKeyName(node.name) === 'retry') {
        const v = unwrap(node.initializer)
        // `retry: 0` and `retry: false` switch retrying off; anything else turns it on or hides the count.
        const off = v.kind === ts.SyntaxKind.FalseKeyword || numericValue(v, consts) === 0
        if (!off) add(node, 'retry', undefined)
      }
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'retry') {
      add(node, 'retry', undefined)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return sites
}
