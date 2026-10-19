/** Scanner for the fixed-wait guard: finds every place test code waits a fixed time or retries, by walking the TypeScript syntax tree so a string or template that holds a child script's source is never mistaken for test code. */
import ts from 'typescript'

export type WaitKind = 'timer' | 'sleep' | 'retry'

export interface WaitSite {
  /** `<file>::<enclosing function or test title>#<ordinal>`: stable under edits elsewhere in the file, unlike a line number. */
  readonly key: string
  readonly kind: WaitKind
  readonly line: number
  /** The first line of the flagged call or property, for a failure message. */
  readonly text: string
}

const TIMER_NAMES = new Set(['setTimeout', 'setInterval'])
const TIMER_MODULES = new Set(['node:timers', 'timers', 'node:timers/promises', 'timers/promises'])
/** `sleep(50)`, `delay(50)`, `realDelay(50)` and their `Ms` / `Sync` spellings: a helper that waits a number it was handed. */
const SLEEP_NAME = /(sleep|delay)(ms|sync)?$/i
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

/** Every spelling the scan can flag contains one of these words, so a file without any of them is skipped before it is parsed. */
const WORTH_PARSING = /setTimeout|setInterval|sleep|delay|retry|Atomics/i

/** Keys the scan found that the baseline does not list (new sites), and baseline keys the scan no longer finds (fixed or moved sites). */
export function diffAgainstBaseline(found: readonly string[], baseline: Readonly<Record<string, string>>): { added: string[]; stale: string[] } {
  const known = new Set(Object.keys(baseline))
  const seen = new Set(found)
  return { added: found.filter((k) => !known.has(k)), stale: [...known].filter((k) => !seen.has(k)) }
}

/** Every fixed wait and retry in one source text. `fileName` is the repo-relative path, used in keys and to choose the script kind. */
export function collectFixedWaits(source: string, fileName: string): WaitSite[] {
  if (!WORTH_PARSING.test(source)) return []
  const sf =ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName))
  const consts = numericConsts(sf)
  const timers = timerAliases(sf)
  const ordinals = new Map<string, number>()
  const sites: WaitSite[] = []

  const add = (node: ts.Node, kind: WaitKind): void => {
    const name = enclosingName(node)
    const next = (ordinals.get(name) ?? 0) + 1
    ordinals.set(name, next)
    const firstLine = node.getText(sf).split('\n')[0] ?? ''
    sites.push({
      key: `${fileName}::${name}#${next}`,
      kind,
      line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      text: firstLine.trim(),
    })
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node)
      if (name !== null) {
        if (timers.has(name)) {
          // `setTimeout(cb, ms)` puts the delay second, the promisified `setTimeout(ms, value)` first; either numeric argument is a fixed wait.
          const delay = node.arguments.slice(0, 2).some((a) => numericValue(a, consts) !== undefined)
          if (delay) add(node, 'timer')
        } else if (SLEEP_NAME.test(name)) {
          const first = node.arguments[0]
          if (first !== undefined && numericValue(first, consts) !== undefined) add(node, 'sleep')
        } else if (name === 'wait' && ts.isPropertyAccessExpression(unwrap(node.expression)) && baseIdentifier(node.expression) === 'Atomics') {
          // `Atomics.wait(view, index, value, timeoutMs)` is a blocking sleep when nothing ever notifies it.
          const timeout = node.arguments[3]
          if (timeout !== undefined && numericValue(timeout, consts) !== undefined) add(node, 'sleep')
        } else if (name === 'retry' && ts.isPropertyAccessExpression(unwrap(node.expression))) {
          add(node, 'retry')
        }
      }
    } else if (ts.isPropertyAssignment(node)) {
      if (propertyKeyName(node.name) === 'retry') {
        const v = unwrap(node.initializer)
        // `retry: 0` and `retry: false` switch retrying off; anything else turns it on or hides the count.
        const off = v.kind === ts.SyntaxKind.FalseKeyword || numericValue(v, consts) === 0
        if (!off) add(node, 'retry')
      }
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'retry') {
      add(node, 'retry')
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return sites
}
