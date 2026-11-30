// Guard: a timed spawnSync, execFileSync or execSync in src/ or scripts/ sets killSignal SIGKILL;

// Unknown options fail closed.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const SRC = path.join(REPO, 'src')
const SCRIPTS = path.join(REPO, 'scripts')

const SPAWN_NAMES = new Set(['spawnSync', 'execFileSync', 'execSync'])
const SPAWN_WORD = /\b(?:spawnSync|execFileSync|execSync)\b/
const SUBST = '__TG_SUBST__'
const MAX_DEPTH = 8

type Level = 'absent' | 'present' | 'unknown'
type Kill = 'absent' | 'sigkill' | 'graceful' | 'other' | 'unknown'
interface Facts { readonly timeout: Level; readonly kill: Kill }
interface Checked { readonly file: string; readonly line: number; readonly name: string; readonly risky: boolean }
/** One declaration of a name: its initializer, and the scope node (function, block, file) that holds it. */
interface Binding { readonly init: ts.Expression | undefined; readonly owner: ts.Node }
interface Scope {
  readonly decls: ReadonlyMap<string, ReadonlyArray<Binding>>
  /** Identifiers whose `.timeout` is assigned or first passed to Object.assign, resolved to their binding. */
  readonly timedRefs: ReadonlyArray<ts.Identifier>
  readonly mutatedRefs: ReadonlyArray<ts.Identifier>
}

const NONE: Facts = { timeout: 'absent', kill: 'absent' }
const UNKNOWN: Facts = { timeout: 'unknown', kill: 'unknown' }

/** A call is risky when it may time out and no SIGKILL or justified graceful SIGTERM ends its child. */
function isRisky(f: Facts): boolean {
  return f.timeout !== 'absent' && f.kill !== 'sigkill' && f.kill !== 'graceful'
}

/** The nearest enclosing node that opens a binding scope: a function, block, loop, catch, case or the file. */
function scopeOf(node: ts.Node): ts.Node {
  let at = node.parent
  while (!(ts.isFunctionLike(at) || ts.isBlock(at) || ts.isSourceFile(at) || ts.isCaseBlock(at) || ts.isCatchClause(at)
    || ts.isForStatement(at) || ts.isForInStatement(at) || ts.isForOfStatement(at))) at = at.parent
  return at
}

/** The bindings a reference reaches: the nearest enclosing scope declaring its name, or undefined. */
function bindingsOf(scope: Scope, ref: ts.Identifier): ReadonlyArray<Binding> | undefined {
  const named = scope.decls.get(ref.text)
  if (named === undefined) return undefined
  for (let at: ts.Node = ref.parent; ; at = at.parent) {
    const here = named.filter((b) => b.owner === at)
    if (here.length > 0) return here
    if (ts.isSourceFile(at)) return undefined
  }
}

/** True when a ref resolves to a binding in `bound`: a same-named binding in another scope does not count. */
function reachesSame(scope: Scope, refs: ReadonlyArray<ts.Identifier>, bound: ReadonlyArray<Binding>): boolean {
  return refs.some((ref) => (bindingsOf(scope, ref) ?? []).some((b) => bound.includes(b)))
}

/** Every binding by name and scope: its initializer, or undefined for a parameter or destructured name. */

// A bare declaration has no initializer either.
function buildScope(sf: ts.SourceFile): Scope {
  const decls = new Map<string, Binding[]>()
  const timedRefs: ts.Identifier[] = []
  const mutatedRefs: ts.Identifier[] = []
  const add = (name: string, init: ts.Expression | undefined, at: ts.Node): void => {
    decls.set(name, [...(decls.get(name) ?? []), { init, owner: scopeOf(at) }])
  }
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) add(node.name.text, node.initializer, node)
    else if ((ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) add(node.name.text, undefined, node)
    else if (ts.isBinaryExpression(node) && isAssignmentKind(node.operatorToken.kind)) {
      const owner = timeoutOwner(node.left)
      if (owner !== undefined) timedRefs.push(owner)
    } else if (ts.isCallExpression(node) && isObjectAssign(node) && node.arguments[0] !== undefined && ts.isIdentifier(node.arguments[0])) {
      // Object.assign writes its keys into the first argument, and no rule here follows those writes.
      mutatedRefs.push(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { decls, timedRefs, mutatedRefs }
}

function isAssignmentKind(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment
}

/** The identifier `o` of an assignment target `o.timeout` or `o['timeout']`; undefined for any other target. */
function timeoutOwner(target: ts.Expression): ts.Identifier | undefined {
  if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && target.name.text === 'timeout') {
    return target.expression
  }
  if (ts.isElementAccessExpression(target) && ts.isIdentifier(target.expression)
    && ts.isStringLiteralLike(target.argumentExpression) && target.argumentExpression.text === 'timeout') {
    return target.expression
  }
  return undefined
}

function factsOf(expr: ts.Expression, scope: Scope, depth: number): Facts[] {
  if (depth > MAX_DEPTH) return [UNKNOWN]
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return factsOf(expr.expression, scope, depth + 1)
  }
  if (ts.isConditionalExpression(expr)) {
    return [...factsOf(expr.whenTrue, scope, depth + 1), ...factsOf(expr.whenFalse, scope, depth + 1)]
  }
  if (ts.isObjectLiteralExpression(expr)) return foldProperties(expr.properties, scope, depth + 1)
  if (ts.isArrayLiteralExpression(expr) || expr.kind === ts.SyntaxKind.NullKeyword) return [NONE]
  if (ts.isIdentifier(expr)) {
    if (expr.text === 'undefined') return [NONE]
    const bound = bindingsOf(scope, expr)
    if (bound === undefined) return [UNKNOWN]
    if (reachesSame(scope, scope.mutatedRefs, bound)) return [UNKNOWN]
    const facts = bound.flatMap((b) => (b.init === undefined ? [UNKNOWN] : factsOf(b.init, scope, depth + 1)))
    // Any later `<id>.timeout =` reaching this binding may set the timeout: the options object counts as timed.
    return reachesSame(scope, scope.timedRefs, bound) ? facts.map((f): Facts => ({ timeout: 'present', kill: f.kill })) : facts
  }
  if (ts.isCallExpression(expr) && isObjectAssign(expr)) return foldArguments(expr.arguments, scope, depth + 1)
  return [UNKNOWN]
}

function foldProperties(props: ReadonlyArray<ts.ObjectLiteralElementLike>, scope: Scope, depth: number): Facts[] {
  let states: Facts[] = [NONE]
  for (const prop of props) states = dedupe(states.flatMap((s) => applyProperty(s, prop, scope, depth)))
  return states
}

/** Object.assign merges each argument in order, which is the same overwrite a spread does. */
function foldArguments(args: ReadonlyArray<ts.Expression>, scope: Scope, depth: number): Facts[] {
  let states: Facts[] = [NONE]
  for (const arg of args) states = dedupe(states.flatMap((s) => factsOf(arg, scope, depth).map((f) => mergeSpread(s, f))))
  return states
}

function applyProperty(state: Facts, prop: ts.ObjectLiteralElementLike, scope: Scope, depth: number): Facts[] {
  if (ts.isSpreadAssignment(prop)) return factsOf(prop.expression, scope, depth).map((f) => mergeSpread(state, f))
  if (ts.isShorthandPropertyAssignment(prop)) return setOption(state, prop.name.text, prop.name, scope, depth)
  if (ts.isPropertyAssignment(prop)) return setOption(state, propertyKey(prop.name, scope), prop.initializer, scope, depth)
  // A method or accessor holds a function, never a number or a signal name, so its value is not read.
  return setOption(state, propertyKey(prop.name, scope), undefined, scope, depth)
}

function setOption(state: Facts, key: string | undefined, value: ts.Expression | undefined, scope: Scope, depth: number): Facts[] {
  if (key === undefined) return [{ timeout: state.timeout === 'absent' ? 'unknown' : state.timeout, kill: 'unknown' }]
  if (key === 'timeout') return [{ timeout: 'present', kill: state.kill }]
  if (key === 'killSignal') return killFacts(value, scope, depth).map((kill) => ({ timeout: state.timeout, kill }))
  return [state]
}

/** The state after a spread of `f`: a later value overwrites an earlier one, and an unknown spread may set either key. */
function mergeSpread(state: Facts, f: Facts): Facts {
  const timeout: Level = f.timeout === 'absent'
    ? state.timeout
    : f.timeout === 'present' || state.timeout === 'present' ? 'present' : 'unknown'
  const kill: Kill = f.kill === 'absent' ? state.kill : f.kill
  return { timeout, kill }
}

function dedupe(list: readonly Facts[]): Facts[] {
  const seen = new Map<string, Facts>()
  for (const f of list) seen.set(`${f.timeout}|${f.kill}`, f)
  return [...seen.values()]
}

function propertyKey(name: ts.PropertyName, scope: Scope): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name)) return constantString(name.expression, scope, 0)
  return undefined
}

function constantString(expr: ts.Expression, scope: Scope, depth: number): string | undefined {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
  if (!ts.isIdentifier(expr) || depth > MAX_DEPTH) return undefined
  const bound = bindingsOf(scope, expr)
  const only = bound?.length === 1 ? bound[0]?.init : undefined
  return only === undefined ? undefined : constantString(only, scope, depth + 1)
}

const GRACEFUL_LINE = /^\/\/\s*graceful:\s*\S/
const UNTIMED_LINE = /^\/\/\s*untimed:\s*\S/

/** A `// <tag>: <reason>` comment (tagLine) after the node on its line, or directly above it. */
function hasTagComment(expr: ts.Node, tagLine: RegExp): boolean {
  const sf = expr.getSourceFile()
  const line = sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line
  return commentsOf(sf).some((c) => {
    if (!tagLine.test(sf.text.slice(c.pos, c.end))) return false
    const commentLine = sf.getLineAndCharacterOfPosition(c.pos).line
    if (commentLine === line) return c.pos >= expr.end
    if (commentLine !== line - 1) return false
    const lineStart = sf.getPositionOfLineAndCharacter(commentLine, 0)
    return sf.text.slice(lineStart, c.pos).trim() === ''
  })
}

const commentsByFile = new WeakMap<ts.SourceFile, readonly ts.CommentRange[]>()

/** Every comment in the file, read from the trivia around each token; a `//` inside a string is not one. */
function commentsOf(sf: ts.SourceFile): readonly ts.CommentRange[] {
  const known = commentsByFile.get(sf)
  if (known !== undefined) return known
  const out: ts.CommentRange[] = []
  const walk = (node: ts.Node): void => {
    for (const child of node.getChildren(sf)) {
      // A comment on the token's own line is trailing trivia; a comment on a later line is leading trivia.
      const leading = ts.getLeadingCommentRanges(sf.text, child.pos) ?? []
      const trailing = ts.getTrailingCommentRanges(sf.text, child.end) ?? []
      out.push(...leading, ...trailing)
      walk(child)
    }
  }
  walk(sf)
  commentsByFile.set(sf, out)
  return out
}

/** SIGTERM is graceful only as a killSignal property's value, with a justified comment on that line; SIGKILL is sigkill. */
function stringSignal(expr: ts.StringLiteralLike): Kill {
  if (expr.text === 'SIGKILL') return 'sigkill'
  if (expr.text !== 'SIGTERM') return 'other'
  const direct = ts.isPropertyAssignment(expr.parent) && expr.parent.initializer === expr
  return direct && hasTagComment(expr, GRACEFUL_LINE) ? 'graceful' : 'other'
}

/** SIGKILL or 9 is sigkill; SIGTERM is graceful only with a justified comment; any other value is other. */
function killFacts(expr: ts.Expression | undefined, scope: Scope, depth: number): Kill[] {
  if (expr === undefined || depth > MAX_DEPTH) return ['unknown']
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [stringSignal(expr)]
  if (ts.isNumericLiteral(expr)) return [Number(expr.text) === 9 ? 'sigkill' : 'other']
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return killFacts(expr.expression, scope, depth + 1)
  }
  if (ts.isConditionalExpression(expr)) {
    return [...killFacts(expr.whenTrue, scope, depth + 1), ...killFacts(expr.whenFalse, scope, depth + 1)]
  }
  if (ts.isIdentifier(expr)) {
    const bound = bindingsOf(scope, expr)
    if (bound === undefined) return ['unknown']
    return bound.flatMap((b) => killFacts(b.init, scope, depth + 1))
  }
  return ['unknown']
}

function isObjectAssign(call: ts.CallExpression): boolean {
  const callee = call.expression
  return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
    && callee.expression.text === 'Object' && callee.name.text === 'assign'
}

/** The name an expression reaches: a sync name through a file-local alias, a property name, or a string element. */
function namedCallee(expr: ts.Expression, scope: Scope, depth: number): string | undefined {
  if (depth > MAX_DEPTH) return undefined
  if (ts.isIdentifier(expr)) {
    const names = (bindingsOf(scope, expr) ?? []).flatMap((b) => {
      const name = b.init === undefined ? undefined : namedCallee(b.init, scope, depth + 1)
      return name === undefined ? [] : [name]
    })
    return names.find((name) => SPAWN_NAMES.has(name)) ?? expr.text
  }
  if (ts.isElementAccessExpression(expr)) {
    return ts.isStringLiteralLike(expr.argumentExpression) ? expr.argumentExpression.text : undefined
  }
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : undefined
}

function calleeName(call: ts.CallExpression, scope: Scope): string | undefined {
  const callee = call.expression
  if (ts.isPropertyAccessExpression(callee) && (callee.name.text === 'call' || callee.name.text === 'apply')) {
    return namedCallee(callee.expression, scope, 0)
  }
  return namedCallee(callee, scope, 0)
}

/** The spawn's arguments: `.call` drops its thisArg, `.apply` reads its array; undefined when unreadable. */
function spawnArgs(call: ts.CallExpression): ts.Expression[] | undefined {
  const callee = call.expression
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'call') return call.arguments.slice(1)
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'apply') {
    const list = call.arguments[1]
    return list !== undefined && ts.isArrayLiteralExpression(list) ? [...list.elements] : undefined
  }
  return [...call.arguments]
}

/** The options argument: after the command for execSync, after the file and args otherwise (an array in that slot is the args). */
function optionsOf(name: string, args: ReadonlyArray<ts.Expression>): ts.Expression | undefined {
  if (name === 'execSync') return args[1]
  if (args.length >= 3) return args[2]
  const second = args[1]
  return second === undefined || ts.isArrayLiteralExpression(second) ? undefined : second
}

function callFacts(call: ts.CallExpression, name: string, scope: Scope): Facts[] {
  const args = spawnArgs(call)
  const spread = call.arguments.some((a) => ts.isSpreadElement(a)) || args?.some((a) => ts.isSpreadElement(a))
  if (args === undefined || spread) return [UNKNOWN]
  const options = optionsOf(name, args)
  return options === undefined ? [NONE] : factsOf(options, scope, 0)
}

/** A node that names a sync spawn: an identifier, or the string key of an element access such as `cp['spawnSync']`. */
function spawnNameNode(node: ts.Node): ts.Identifier | ts.StringLiteralLike | undefined {
  if (ts.isIdentifier(node) && SPAWN_NAMES.has(node.text)) return node
  if (ts.isStringLiteralLike(node) && SPAWN_NAMES.has(node.text) && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node) return node
  return undefined
}

function isCalleeOf(expr: ts.Expression): boolean {
  return ts.isCallExpression(expr.parent) && expr.parent.expression === expr
}

/** Whether the call scan already follows a sync name: a direct call (also through `.call`, `.apply` or an element access), a same-file variable whose calls it follows by name, a plain import or binding of the same name, or an object key. Any other use is a violation, so a renamed, wrapped or passed-on spawn cannot slip past. */
function isAccountedName(named: ts.Identifier | ts.StringLiteralLike): boolean {
  const p = named.parent
  if (ts.isCallExpression(p)) return p.expression === named
  if (ts.isElementAccessExpression(p)) return p.argumentExpression === named && isCalleeOf(p)
  if (ts.isPropertyAccessExpression(p)) return p.name === named ? isCalleeOf(p) : (p.name.text === 'call' || p.name.text === 'apply') && isCalleeOf(p)
  if (ts.isVariableDeclaration(p)) return true
  if (ts.isImportSpecifier(p) || ts.isBindingElement(p)) return p.name === named && p.propertyName === undefined
  return ts.isPropertyAssignment(p) && p.name === named
}

/** Walks one parsed file; a template literal's text is parsed as a fragment and walked with its own scope. */
function scanAst(sf: ts.SourceFile, file: string, lineBase: number, out: Checked[]): void {
  const scope = buildScope(sf)
  const lineOf = (node: ts.Node): number => lineBase + sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const scanTemplate = (text: string, node: ts.Node): void => {
    if (!SPAWN_WORD.test(text)) return
    const fragment = ts.createSourceFile(`${file}#template`, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    scanAst(fragment, file, lineOf(node) - 1, out)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node, scope)
      if (name !== undefined && SPAWN_NAMES.has(name)) {
        out.push({ file, line: lineOf(node), name, risky: callFacts(node, name, scope).some(isRisky) })
      }
    } else if (ts.isNoSubstitutionTemplateLiteral(node)) {
      scanTemplate(node.text, node)
    } else if (ts.isTemplateExpression(node)) {
      scanTemplate(node.templateSpans.reduce((text, span) => `${text}${SUBST}${span.literal.text}`, node.head.text), node)
    }
    const named = spawnNameNode(node)
    // Ruling 36: an indirect reference passes only with an untimed reason, not a graceful one.
    if (named !== undefined && !isAccountedName(named)) out.push({ file, line: lineOf(node), name: named.text, risky: !hasTagComment(named, UNTIMED_LINE) })
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

function scanSource(text: string, file: string): Checked[] {
  const out: Checked[] = []
  scanAst(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS), file, 0, out)
  return out
}

const isTsSource = (name: string): boolean => name.endsWith('.ts') && !name.endsWith('.d.ts')
const isScriptSource = (name: string): boolean => /\.(?:ts|mts|cts|mjs|js)$/.test(name) && !/\.d\.(?:ts|mts|cts)$/.test(name)
const repoPath = (abs: string): string => path.relative(REPO, abs).split(path.sep).join('/')

function sourceFiles(dir: string, isSource: (name: string) => boolean): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full, isSource))
    else if (isSource(entry.name)) out.push(full)
  }
  return out
}

// Not seen: an aliased function name, a call built from a string, a spawn outside the scanned files.

// Scanned: src/ .ts files, and scripts/ .ts, .mts, .cts, .mjs and .js files.
function scanTree(): Checked[] {
  // Measured 585 src .ts files on 2026-11-28; the floor sits well below so ordinary churn cannot fire it.
  const src = pinnedPopulation({
    what: 'src/**/*.ts files',
    items: sourceFiles(SRC, isTsSource).map(repoPath),
    floor: 400,
    mustInclude: ['src/process_util.ts', 'src/bridges/shim_common.ts'],
  })
  // Measured 57 scripts/ source files on 2026-11-30; the floor sits well below so churn cannot fire it.
  const scripts = pinnedPopulation({
    what: 'scripts/**/*.{ts,mts,cts,mjs,js} files',
    items: sourceFiles(SCRIPTS, isScriptSource).map(repoPath),
    floor: 40,
    mustInclude: ['scripts/build-stamp.mjs', 'scripts/check-repo-description.mjs'],
  })
  return [...src, ...scripts].flatMap((rel) => scanSource(readFileSync(path.join(REPO, rel), 'utf8'), rel))
}

describe('a timed spawnSync, execFileSync or execSync ends its child with SIGKILL', () => {
  it('has no call in src/ or scripts/ that sets a timeout without killSignal SIGKILL', () => {
    const bad = scanTree().filter((c) => c.risky).map((c) => `${c.file}:${c.line}  ${c.name}`)
    expect(bad, `these calls time out with the default SIGTERM, which a child that ignores it outlives; set killSignal: 'SIGKILL' beside timeout`).toEqual([])
  })

  it('sees every spawn call in src/, so an empty scan cannot pass', () => {
    const checked = scanTree()
    const files = new Set(checked.map((c) => c.file))
    expect(checked.length).toBeGreaterThanOrEqual(40)
    for (const known of ['src/process_util.ts', 'src/cli_doctor.ts', 'src/bridges/shim_common.ts', 'scripts/build-stamp.mjs']) {
      expect(files.has(known), `${known} has a spawn call and the scan did not see it`).toBe(true)
    }
  })

  // HAND-DERIVED: each sample is a few lines written for one shape; no producer output is involved.
  const SAMPLES: readonly (readonly [string, readonly string[], boolean])[] = [
    ['an inline call with a timeout and no killSignal', ["spawnSync('ps', [], { timeout: 500 })"], true],
    ['a timeout with killSignal SIGTERM', ["spawnSync('ps', [], { timeout: 500, killSignal: 'SIGTERM' })"], true],
    ['a multi-line options object with a timeout and no killSignal', ['spawnSync(', "  'ps',", '  [],', '  {', '    timeout: 500,', '    encoding: "utf8",', '  },', ')'], true],
    ['a timeout with killSignal 15, a number other than 9', ["spawnSync('ps', [], { timeout: 500, killSignal: 15 })"], true],
    ['a timeout under a quoted key and no killSignal', ["spawnSync('ps', [], { 'timeout': 500 })"], true],
    ['execFileSync with a timeout and no killSignal', ["execFileSync('ps', [], { timeout: 500 })"], true],
    ['execFileSync with the args omitted and a timeout', ["execFileSync('ps', { timeout: 500 })"], true],
    ['execSync with a timeout and no killSignal', ["execSync('ps -A', { timeout: 500 })"], true],
    ['a killSignal named by a constant holding SIGTERM', ['const KILL = "SIGTERM"', "spawnSync('ps', [], { timeout: 500, killSignal: KILL })"], true],
    ['a timeout inherited from a spread of a same-file object', ['const base = { timeout: 500 }', "spawnSync('ps', [], { ...base })"], true],
    ['a named options variable that sets a timeout', ['const opts = { timeout: 500 }', "spawnSync('ps', [], opts)"], true],
    // HAND-DERIVED: the timed write and Object.assign target are other functions' parameters, not this call's.
    ['a timed assignment to a same-named parameter in another function does not time this options object', ['function arm(o: { timeout?: number }) { o.timeout = 500 }', 'function run() { const o = { encoding: "utf8" }; spawnSync("ps", [], o) }'], false],
    ['an Object.assign into a same-named parameter in another function does not make this options object unknown', ['function merge(o: object) { Object.assign(o, { encoding: "utf8" }) }', 'function run() { const o = { timeout: 500, killSignal: "SIGKILL" }; spawnSync("ps", [], o) }'], false],
    ['an Object.assign that sets a timeout and no killSignal', ["spawnSync('ps', [], Object.assign({ shell: true }, { timeout: 500 }))"], true],
    ['a conditional with a branch that sets a timeout and no killSignal', ["spawnSync('ps', [], flag ? { timeout: 500, killSignal: 'SIGKILL' } : { timeout: 500 })"], true],
    ['a computed key the scanner cannot read', ['function f(k: string) { return spawnSync("ps", [], { [k]: 500 }) }'], true],
    ['an options parameter the scanner cannot resolve', ['function f(opts: object) { return spawnSync("ps", [], opts) }'], true],
    ['a timed call inside a template literal', ['const shim = `const r = spawnSync(process.execPath, [p], { timeout: 500 })`'], true],
    ['a template whose options variable sets a timeout', ['const shim = `const o = { timeout: 500 }; spawnSync("ps", [], o)`'], true],
    ['a spread of an unknown value that sets a timeout', ["spawnSync('ps', [], { ...extra, timeout: 500 })"], true],
    ['a killSignal set before an unknown spread that may replace it', ["spawnSync('ps', [], { timeout: 500, killSignal: 'SIGKILL', ...extra })"], true],
    ['an unknown spread that may carry a timeout', ["spawnSync('git', ['x'], { ...extra })"], true],
    ['a call with no timeout', ["spawnSync('git', ['x'], { stdio: 'ignore' })"], false],
    ['a timeout and SIGKILL split across lines', ['spawnSync(', "  'ps',", '  [],', '  {', '    timeout: 500,', "    killSignal: 'SIGKILL',", '  },', ')'], false],
    ['killSignal as the number 9', ["spawnSync('ps', [], { timeout: 500, killSignal: 9 })"], false],
    ['execSync with SIGKILL', ["execSync('ps -A', { timeout: 500, killSignal: 'SIGKILL' })"], false],
    ['execFileSync with the args omitted and SIGKILL', ["execFileSync('ps', { timeout: 500, killSignal: 'SIGKILL' })"], false],
    ['shorthand timeout and killSignal from constants', ['const timeout = 500', "const killSignal = 'SIGKILL'", "spawnSync('ps', [], { timeout, killSignal })"], false],
    ['a computed key that is a same-file string constant', ["const K = 'timeout'", "spawnSync('ps', [], { [K]: 500, killSignal: 'SIGKILL' })"], false],
    ['a spread of a same-file object, then SIGKILL', ['const base = { timeout: 500 }', "spawnSync('ps', [], { ...base, killSignal: 'SIGKILL' })"], false],
    ['a parameter spread with SIGKILL after it', ['function f(options: object) { return spawnSync("ps", [], { ...options, killSignal: "SIGKILL" }) }'], false],
    ['a conditional whose timed branch sets SIGKILL', ["const bound = flag ? {} : { timeout: 500, killSignal: 'SIGKILL' }", "spawnSync('ps', [], { ...bound })"], false],
    ['an Object.assign with a same-file SIGKILL object', ["const o = { timeout: 500, killSignal: 'SIGKILL' }", "spawnSync('ps', [], Object.assign({ shell: true }, o))"], false],
    ['a template-embedded call with SIGKILL', ["const shim = `const r = spawnSync(process.execPath, [p], { timeout: 500, killSignal: 'SIGKILL' })`"], false],
    ['a two-argument call whose second argument is an array', ["spawnSync('ps', ['-A'])"], false],
    // HAND-DERIVED: (a) a timed call with no killSignal is risky; written from this guard's contract, not its code.
    ['(a) a timed spawnSync with no killSignal', ["spawnSync('ps', [], { timeout: 500 })"], true],
    // HAND-DERIVED: (b) SIGTERM with no graceful comment is risky; no reason is stated for it.
    ['(b) SIGTERM with no graceful comment', ["spawnSync('ps', [], { timeout: 500, killSignal: 'SIGTERM' })"], true],
    // HAND-DERIVED: (b) SIGTERM with a graceful comment on the line above is not risky.
    ['(b) SIGTERM with a graceful comment on the line above', ['// graceful: the child cleans up on SIGTERM', "spawnSync('ps', [], { timeout: 500, killSignal: 'SIGTERM' })"], false],
    // HAND-DERIVED: (b) SIGTERM with a graceful comment after it on the same line is not risky.
    ['(b) SIGTERM with a graceful comment on the same line', ['spawnSync(', "  'ps',", '  [],', "  { timeout: 500, killSignal: 'SIGTERM' }, // graceful: the child cleans up on SIGTERM", ')'], false],
    // HAND-DERIVED: (b) a graceful comment that states no reason does not make SIGTERM acceptable.
    ['(b) SIGTERM with a graceful comment that states no reason', ['// graceful:', "spawnSync('ps', [], { timeout: 500, killSignal: 'SIGTERM' })"], true],
    // HAND-DERIVED: (b) a graceful comment two lines above is not on the line above, so it does not count.
    ['(b) SIGTERM with a graceful comment two lines above', ['// graceful: the child cleans up on SIGTERM', 'const x = 1', "spawnSync('ps', [], { timeout: 500, killSignal: 'SIGTERM' })"], true],
    // HAND-DERIVED: (b) SIGTERM reached through a constant is not accepted: the comment must sit on the killSignal line.
    ['(b) SIGTERM through a constant with a graceful comment above the constant', ['// graceful: the child cleans up on SIGTERM', "const KILL = 'SIGTERM'", "spawnSync('ps', [], { timeout: 500, killSignal: KILL })"], true],
    // HAND-DERIVED: (c) a spawn call through element access with a string-literal name is seen, and risky with no killSignal.
    ['(c) element access with a string-literal name and a timeout', ["cp['spawnSync']('ps', [], { timeout: 500 })"], true],
    // HAND-DERIVED: (c) the same element-access call with SIGKILL is not risky.
    ['(c) element access with a string-literal name and SIGKILL', ["cp['spawnSync']('ps', [], { timeout: 500, killSignal: 'SIGKILL' })"], false],
    // HAND-DERIVED: (a) a graceful marker inside a string literal on the SIGTERM line is text, not a comment, so the call is risky.
    ['(a) SIGTERM with a graceful marker inside a string literal on the same line', ["spawnSync('ps', [], { timeout: 500, killSignal: 'SIGTERM', env: { NOTE: '// graceful: cleanup' } })"], true],
    // HAND-DERIVED: (b) an identifier bound to spawnSync is a spawn call, so a timeout with no killSignal is risky.
    ['(b) an aliased spawnSync with a timeout and no SIGKILL', ['const f = spawnSync', "f('ps', [], { timeout: 500 })"], true],
    // HAND-DERIVED: (c) spawnSync.call takes its options as the fourth argument, after the thisArg, so a timeout with no SIGKILL is risky.
    ['(c) spawnSync.call with a timeout and no SIGKILL', ["spawnSync.call(null, 'ps', [], { timeout: 500 })"], true],
    // HAND-DERIVED: (d) a timeout assigned to the options variable after its initializer, with no killSignal, is risky.
    ['(d) a timeout assigned after the options initializer, no SIGKILL', ['const o = {}', 'o.timeout = 5000', "spawnSync('ps', [], o)"], true],
    // HAND-DERIVED: (a) a graceful marker in a string on the line above is code, not a comment, so the SIGTERM call is risky.
    ['(a) SIGTERM with a graceful marker in a string on the line above', ["const NOTE = '// graceful: cleanup'", "spawnSync('ps', [], { timeout: 500, killSignal: 'SIGTERM' })"], true],
    // HAND-DERIVED: (b) an aliased spawnSync with a timeout and SIGKILL is not risky.
    ['(b) an aliased spawnSync with a timeout and SIGKILL', ['const f = spawnSync', "f('ps', [], { timeout: 500, killSignal: 'SIGKILL' })"], false],
    // HAND-DERIVED: (c) spawnSync.apply reads its options from the array, so a timeout with no SIGKILL is risky.
    ['(c) spawnSync.apply with a timeout and no SIGKILL', ["spawnSync.apply(null, ['ps', [], { timeout: 500 }])"], true],
    // HAND-DERIVED: (c) spawnSync.call with a timeout and SIGKILL is not risky.
    ['(c) spawnSync.call with a timeout and SIGKILL', ["spawnSync.call(null, 'ps', [], { timeout: 500, killSignal: 'SIGKILL' })"], false],
    // HAND-DERIVED: (d) a timeout assigned after the initializer does not undo a SIGKILL set in the initializer.
    ['(d) a timeout assigned after an initializer that sets SIGKILL', ["const o = { killSignal: 'SIGKILL' }", 'o.timeout = 5000', "spawnSync('ps', [], o)"], false],
    // HAND-DERIVED: (e) spelling 1: Object.assign writes a timeout into the options binding the call reads; the binding is unresolved.
    ['(e) Object.assign sets a timeout on the options binding', ["const o = { shell: true }", 'Object.assign(o, { timeout: 500 })', 'spawnSync(c, a, o)'], true],
    // HAND-DERIVED: (e) spelling 2: a destructuring binding renames spawnSync, so its calls are not followed.
    ['(e) a destructured spawnSync renamed to run', ['const { spawnSync: run } = cp', "run('ps', [], { timeout: 500 })"], true],
    // HAND-DERIVED: (e) spelling 3: an import specifier renames spawnSync, so its calls are not followed.
    ['(e) an import of spawnSync renamed to run', ["import { spawnSync as run } from 'node:child_process'", "run('ps', [], { timeout: 500 })"], true],
    // HAND-DERIVED: (e) spelling 4: a parenthesized property access callee is not a direct call of the sync name.
    ['(e) a parenthesized cp.spawnSync callee', ['(cp.spawnSync)(c, a, { timeout: 5 })'], true],
    // HAND-DERIVED: (e) spelling 5: a comma expression wraps the property access callee.
    ['(e) a comma-expression cp.spawnSync callee', ['(0, cp.spawnSync)(c, a, { timeout: 5 })'], true],
    // HAND-DERIVED: (e) spelling 6: spawnSync.bind(null) is a bound function, not a direct call.
    ['(e) spawnSync.bind(null) callee', ['spawnSync.bind(null)(c, a, { timeout: 5 })'], true],
    // HAND-DERIVED: (e) spelling 7: spawnSync passed as a value to Reflect.apply.
    ['(e) spawnSync passed to Reflect.apply', ['Reflect.apply(spawnSync, null, [c, a, { timeout: 5 }])'], true],
    // HAND-DERIVED: (e) negative control: a plain import and a direct timed call with SIGKILL must pass; the plain name is not renamed.
    ['(e) control: a plain import, then a direct timed call with SIGKILL', ["import { spawnSync } from 'node:child_process'", "spawnSync('ps', [], { timeout: 500, killSignal: 'SIGKILL' })"], false],
    // HAND-DERIVED: (a) an untimed comment on the line above an indirect reference passes; its reason names the call site without a timeout.
    ['(a) an indirect reference with an untimed comment on the line above', ['// untimed: rerunWithEnvProxy calls it without a timeout (env_proxy.ts)', 'rerunWithEnvProxy(spawnSync)'], false],
    // HAND-DERIVED: (a) an untimed comment after the indirect reference on its own line passes.
    ['(a) an indirect reference with an untimed comment after it on its line', ['rerunWithEnvProxy(spawnSync) // untimed: env_proxy.ts calls it without a timeout'], false],
    // HAND-DERIVED: (a) an untimed comment two lines above is not on the line above, so it does not count.
    ['(a) an indirect reference with an untimed comment two lines above', ['// untimed: rerunWithEnvProxy calls it without a timeout (env_proxy.ts)', 'const x = 1', 'rerunWithEnvProxy(spawnSync)'], true],
    // HAND-DERIVED: (a) untimed text inside a string literal on the line above is text, not a comment, so the reference stays risky.
    ['(a) an indirect reference with untimed text inside a string on the line above', ["const NOTE = '// untimed: rerunWithEnvProxy calls it without a timeout'", 'rerunWithEnvProxy(spawnSync)'], true],
    // HAND-DERIVED: (a) a direct call that sets a timeout stays risky with an untimed comment above it; the comment exempts indirect references only.
    ['(a) a direct timed spawnSync with an untimed comment on the line above', ['// untimed: rerunWithEnvProxy calls it without a timeout (env_proxy.ts)', "spawnSync('ps', [], { timeout: 500 })"], true],
    // HAND-DERIVED: (a) ruling 36 passes an indirect reference only with an untimed comment; a graceful comment on it does not exempt it.
    ['(a) an indirect reference with a graceful comment on the line above stays risky', ['// graceful: the child cleans up on SIGTERM', 'rerunWithEnvProxy(spawnSync)'], true],
    // HAND-DERIVED: (f) a same-named options binding in another function is not this call's; not risky.
    ['(f) a same-named binding in another function does not flag a SIGKILL call', ['function a() {', "  const opts = { timeout: 500, killSignal: 'SIGKILL' }", "  return spawnSync('ps', [], opts)", '}', 'function b() {', '  const opts = { timeout: 1000 }', '  return opts', '}'], false],
    // HAND-DERIVED: (f) a file-scope options object read by a function call with SIGKILL is not risky.
    ['(f) a file-scope SIGKILL options object read from a function is not risky', ["const opts = { timeout: 500, killSignal: 'SIGKILL' }", 'function a() {', "  return spawnSync('ps', [], opts)", '}'], false],
    // HAND-DERIVED: (f) an inner options binding with no killSignal hides an outer SIGKILL: risky.
    ['(f) an inner untimed binding hides an outer SIGKILL binding of the same name', ["const opts = { timeout: 500, killSignal: 'SIGKILL' }", 'function a() {', '  const opts = { timeout: 500 }', "  return spawnSync('ps', [], opts)", '}'], true],
  ]

  it.each(SAMPLES.map(([name, lines, flagged]) => [name, lines.join('\n'), flagged] as const))('classifies a sample: %s', (_name, source, flagged) => {
    const checked = scanSource(source, 'sample.ts')
    expect(checked.length, 'the scan found no spawn call in the sample, so a pass would prove nothing').toBeGreaterThan(0)
    expect(checked.some((c) => c.risky)).toBe(flagged)
  })

  it('does not take a name inside a string literal, a comment or another call for a spawn call', () => {
    const source = [
      'const s = "spawnSync(\'ps\', [], { timeout: 500 })"',
      "// spawnSync('ps', [], { timeout: 500 })",
      "run('ps', [], { timeout: 500 })",
    ].join('\n')
    expect(scanSource(source, 'sample.ts')).toEqual([])
  })

  it('names the line of the call it flags', () => {
    const source = ['const a = 1', "spawnSync('ps', [], { timeout: 500 })"].join('\n')
    expect(scanSource(source, 'sample.ts').filter((c) => c.risky).map((c) => `${c.file}:${c.line}`)).toEqual(['sample.ts:2'])
  })

  it('names the line of a call inside a template literal', () => {
    const source = ['const shim = `', 'const r = spawnSync(process.execPath, [p], { timeout: 500 })', '`'].join('\n')
    expect(scanSource(source, 'sample.ts').filter((c) => c.risky).map((c) => `${c.file}:${c.line}`)).toEqual(['sample.ts:2'])
  })
})
