import * as fs from 'node:fs'
import * as path from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const ROOT = path.resolve(import.meta.dirname, '../..')
const SCANNED = ['scripts', 'src'].map((dir) => path.join(ROOT, dir))
const SOURCE = /\.[cm]?[jt]s$/
// Pinned so an emptied or moved walk cannot pass the real-tree row vacuously.
const PINNED = ['scripts/install-git-hooks.mjs', 'scripts/check-native-rust.mjs', 'scripts/post-merge.mjs', 'src/process_tree.ts']

function sourcesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' || e.name.startsWith('.') ? [] : sourcesUnder(p)
    return SOURCE.test(e.name) ? [p] : []
  })
}

/** A spawn-family call that may start a detached child: its options literal names `detached`, or a plain `spawn` hides its options behind a spread or a variable. */
function mayBeDetachedSpawn(call: ts.CallExpression, sf: ts.SourceFile): boolean {
  const callee = call.expression
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
  if (!/^spawn/.test(name)) return false
  const literals = call.arguments.filter(ts.isObjectLiteralExpression)
  const named = literals.some((o) =>
    o.properties.some((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText(sf).replace(/['"]/g, '') === 'detached'),
  )
  if (named) return true
  if (name !== 'spawn') return false
  const options = call.arguments[2]
  return (options !== undefined && !ts.isObjectLiteralExpression(options)) || literals.some((o) => o.properties.some(ts.isSpreadAssignment))
}

/** A `process.on` or `process.once` that registers SIGTERM; a non-literal event name counts (fails closed). */
function registersSigterm(call: ts.CallExpression): boolean {
  const callee = call.expression
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression) || callee.expression.text !== 'process') return false
  if (callee.name.text !== 'on' && callee.name.text !== 'once') return false
  const event = call.arguments[0]
  return event !== undefined && (!ts.isStringLiteralLike(event) || event.text === 'SIGTERM')
}

/** `file:line` of each detached spawn that runs, in a function that also registers SIGTERM, with no registration before it. A call to a function of the same file that registers SIGTERM, directly or through another, is a registration too. */
export function armingViolations(text: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  const spawns: ts.CallExpression[] = []
  const registrations: ts.CallExpression[] = []
  const functions: ts.Node[] = []
  const namedCalls: { name: string; call: ts.CallExpression }[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (mayBeDetachedSpawn(node, sf)) spawns.push(node)
      if (registersSigterm(node)) registrations.push(node)
      if (ts.isIdentifier(node.expression)) namedCalls.push({ name: node.expression.text, call: node })
    }
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) functions.push(node)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  const within = (n: ts.Node, fn: ts.Node): boolean => n.getStart(sf) >= fn.getStart(sf) && n.end <= fn.end
  const armers = new Set<string>()
  for (let grew = true; grew; ) {
    grew = false
    for (const fn of functions) {
      const name = ts.isFunctionDeclaration(fn) ? fn.name?.text : undefined
      if (name === undefined || armers.has(name) || !registrations.some((r) => within(r, fn))) continue
      armers.add(name)
      registrations.push(...namedCalls.filter((c) => c.name === name).map((c) => c.call))
      grew = true
    }
  }
  const found = new Set<string>()
  for (const fn of functions) {
    const inside = (n: ts.Node): boolean => within(n, fn)
    const regs = registrations.filter(inside)
    if (regs.length === 0) continue
    for (const spawn of spawns.filter(inside)) {
      const at = spawn.getStart(sf)
      if (!regs.some((r) => r.getStart(sf) < at)) found.add(`${fileName}:${sf.getLineAndCharacterOfPosition(at).line + 1}`)
    }
  }
  return [...found]
}

// HAND-DERIVED: written by hand from the pre-fix order of runLefthook (spawn, then process.on), not captured from a run.
const SPAWN_THEN_HANDLER = `function runLefthook(command, shell, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(command, ['install'], { stdio: 'inherit', shell, detached: process.platform !== 'win32' })
    const signalHandlers = ENDING_SIGNALS.map((signal) => {
      const handler = () => {
        endTree(child)
        process.exit(1)
      }
      process.on(signal, handler)
      return [signal, handler]
    })
  })
}`

// HAND-DERIVED: written by hand as the armed-first order the fix uses, not captured from a run.
const HANDLER_THEN_SPAWN = `function runLefthook(command, shell, timeoutMs) {
  return new Promise((resolve) => {
    let child
    const signalHandlers = ENDING_SIGNALS.map((signal) => {
      const handler = () => {
        if (child !== undefined) endTree(child)
        process.exit(1)
      }
      process.on(signal, handler)
      return [signal, handler]
    })
    child = spawn(command, ['install'], { stdio: 'inherit', shell, detached: process.platform !== 'win32' })
  })
}`

// HAND-DERIVED: a detached spawn followed by a process.on('exit') listener, which is not a SIGTERM registration.
const SPAWN_THEN_EXIT_LISTENER = `function waitForStub() {
  const child = spawn('lefthook', ['install'], { detached: true })
  process.on('exit', () => child.kill())
}`

describe('signal handlers are armed before a detached spawn', () => {
  it('flags a detached spawn that comes before the SIGTERM registration in the same function', () => {
    expect(armingViolations(SPAWN_THEN_HANDLER, 'install-git-hooks.mjs')).toEqual(['install-git-hooks.mjs:3'])
  })

  it('accepts the armed-first order', () => {
    expect(armingViolations(HANDLER_THEN_SPAWN, 'install-git-hooks.mjs')).toEqual([])
  })

  it('ignores a detached spawn whose only later listener is not SIGTERM', () => {
    expect(armingViolations(SPAWN_THEN_EXIT_LISTENER, 'stub.mjs')).toEqual([])
  })

  // Both sites arm through a helper and hide `detached` from the call, so each row strips the early arming line from the real source.
  it.each([
    ['src/process_tree.ts', /^ {2}hook\(\)\r?\n(?= {2}let child)/m],
    ['scripts/post-merge.mjs', /^ +hookOwnerListeners\(\)\r?\n(?= +const child = spawn)/m],
  ])('flags %s once its helper call before spawn is gone', (file, armingLine) => {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8')
    const stripped = source.replace(armingLine, '')
    expect(stripped).not.toBe(source)
    expect(armingViolations(source, file)).toEqual([])
    expect(armingViolations(stripped, file)).toHaveLength(1)
  })

  it('finds no violation in the real scripts/ and src/ tree, over a pinned population', () => {
    const files = pinnedPopulation({
      what: 'scripts/ and src/ source files',
      items: SCANNED.flatMap(sourcesUnder).map((f) => path.relative(ROOT, f).split(path.sep).join('/')),
      floor: 500,
      mustInclude: PINNED,
    })
    const violations = files.flatMap((f) => armingViolations(fs.readFileSync(path.join(ROOT, f), 'utf8'), f))
    expect(violations).toEqual([])
  })
})
