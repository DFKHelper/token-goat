// Guard: every synchronous git start in scripts/ names a timeout that SIGKILLs it. src/ is covered by git_calls_are_bounded.test.ts; this file covers the scripts that run in hooks and gates. A call is a git start when its program is the literal 'git' (or a 'git ...' command line for execSync), a gitExecutable(...) call, or an identifier initialised from one in the same file. Limit: a git start made through a wrapper that receives 'git' as an argument (refresh-dependabot-lock's run()) is not seen here; the wrapper's own spawn is checked where it is written.

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const SCRIPTS_DIR = path.join(REPO, 'scripts')
const SOURCE = /\.(?:ts|mts|cts|mjs|cjs|js)$/
const SYNC_STARTS = new Set(['spawnSync', 'execFileSync', 'execSync'])

export interface UnboundedGitStart {
  line: number
  name: string
  reason: string
}

function listScripts(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...listScripts(full))
    else if (SOURCE.test(e.name)) out.push(path.relative(REPO, full).split(path.sep).join('/'))
  }
  return out
}

function containsGitExecutable(node: ts.Node): boolean {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'gitExecutable') return true
  return ts.forEachChild(node, containsGitExecutable) === true
}

function isGitProgram(arg: ts.Expression | undefined, gitIdents: ReadonlySet<string>, name: string): boolean {
  if (arg === undefined) return false
  if (ts.isStringLiteralLike(arg)) return name === 'execSync' ? /^git(\s|$)/.test(arg.text) : arg.text === 'git'
  if (ts.isTemplateExpression(arg)) return name === 'execSync' && /^git(\s|$)/.test(arg.head.text)
  if (ts.isCallExpression(arg)) return containsGitExecutable(arg)
  if (ts.isIdentifier(arg)) return gitIdents.has(arg.text)
  return false
}

/** Why the options argument does not bound the call, or undefined when it names a timeout that SIGKILLs. */
function timeoutProblem(options: ts.Expression | undefined): string | undefined {
  if (options === undefined) return 'no options, so no timeout'
  if (!ts.isObjectLiteralExpression(options)) return 'options are not a literal object'
  const props = new Map<string, ts.Expression | undefined>()
  for (const p of options.properties) {
    if (ts.isSpreadAssignment(p)) return 'spread options hide the timeout'
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) props.set(p.name.text, p.initializer)
    else if (ts.isShorthandPropertyAssignment(p)) props.set(p.name.text, undefined)
  }
  if (!props.has('timeout')) return 'no timeout'
  const timeout = props.get('timeout')
  if (timeout !== undefined && ts.isNumericLiteral(timeout) && Number(timeout.text) === 0) return 'timeout: 0 never fires'
  if (timeout !== undefined && ts.isIdentifier(timeout) && timeout.text === 'undefined') return 'timeout: undefined never fires'
  const signal = props.get('killSignal')
  if (!signal || !ts.isStringLiteralLike(signal) || signal.text !== 'SIGKILL') return "no killSignal: 'SIGKILL'"
  return undefined
}

const CHILD_PROCESS = new Set(['child_process', 'node:child_process'])

/** Local names an import binds to a synchronous start, so `import { spawnSync as run }` is judged as spawnSync. */
function childProcessAliases(sf: ts.SourceFile): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !CHILD_PROCESS.has(st.moduleSpecifier.text)) continue
    const bindings = st.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = (el.propertyName ?? el.name).text
        if (SYNC_STARTS.has(imported)) aliases.set(el.name.text, imported)
      }
    }
  }
  return aliases
}

/** The synchronous start a call makes: a bare or aliased name, or a member of a namespace import (`cp.spawnSync`). */
function syncCallee(call: ts.CallExpression, aliases: ReadonlyMap<string, string>): string | undefined {
  const callee = call.expression
  if (ts.isIdentifier(callee)) return aliases.get(callee.text) ?? (SYNC_STARTS.has(callee.text) ? callee.text : undefined)
  if (ts.isPropertyAccessExpression(callee) && SYNC_STARTS.has(callee.name.text)) return callee.name.text
  return undefined
}

/** True when a function whose name says git encloses the call: its program may be a parameter or a shell wrapper (runGitProbe). */
function insideGitFunction(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isVariableDeclaration(at)) && at.name && ts.isIdentifier(at.name) && /[gG]it(?![a-z])/.test(at.name.text) && !ts.isCallExpression((at as ts.VariableDeclaration).initializer ?? at)) return true
  }
  return false
}

/** Synchronous git starts in one source file that no timeout bounds. Pure, so negative controls run on in-memory text. */
export function unboundedGitStarts(code: string, file: string): UnboundedGitStart[] {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const gitIdents = new Set<string>()
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && containsGitExecutable(node.initializer)) {
      gitIdents.add(node.name.text)
    }
    ts.forEachChild(node, collect)
  }
  collect(sf)
  const aliases = childProcessAliases(sf)
  const out: UnboundedGitStart[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = syncCallee(node, aliases)
      const program = node.arguments[0]
      const named = program !== undefined && !ts.isStringLiteralLike(program) && insideGitFunction(node)
      if (name !== undefined && (named || isGitProgram(program, gitIdents, name))) {
        const reason = timeoutProblem(name === 'execSync' ? node.arguments[1] : node.arguments[2])
        if (reason !== undefined) out.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, name, reason })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

describe('git starts in scripts/ are bounded', () => {
  // Provenance: HAND-DERIVED. The .cjs extension is the one the guard's source filter names; a script in that form is a source too.
  it.each(['scripts/hook.cjs', 'scripts/hook.mjs', 'scripts/hook.ts'])('lists %s as a script source', (rel) => {
    expect(SOURCE.test(rel)).toBe(true)
  })

  it('every synchronous git start in scripts/ names a timeout that SIGKILLs it', () => {
    const files = pinnedPopulation({
      what: 'source files under scripts/',
      items: listScripts(SCRIPTS_DIR),
      floor: 40,
      mustInclude: ['scripts/post-merge.mjs', 'scripts/parser-fingerprint.mjs', 'scripts/lock-commit-subject.mjs'],
    })
    const violations = files.flatMap((rel) =>
      unboundedGitStarts(readFileSync(path.join(REPO, rel), 'utf8'), rel).map((v) => `${rel}:${v.line} ${v.name}: ${v.reason}`),
    )
    expect(violations, 'a git start with no timeout can hang a hook or gate: add timeout and killSignal SIGKILL').toEqual([])
  })

  it.each([
    ["spawnSync('git', ['status'], { cwd })", 1],
    ["spawnSync('git', ['status'], { cwd, timeout: 5_000, killSignal: 'SIGKILL' })", 0],
    ["spawnSync('git', ['status'], { cwd, timeout: 5_000 })", 1],
    ["spawnSync('git', ['status'])", 1],
    ["const r = spawnSync('git', ['status'], opts)", 1],
    ["spawnSync('git', ['status'], { ...base, timeout: 5_000, killSignal: 'SIGKILL' })", 1],
    ["execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })", 1],
    ["execFileSync('git', ['rev-parse', 'HEAD'], { timeout: 5_000, killSignal: 'SIGKILL' })", 0],
    ["execSync('git status', { cwd })", 1],
    ["execSync('git status', { timeout: 5_000, killSignal: 'SIGKILL' })", 0],
    ["const exe = gitExecutable(cwd)\nspawnSync(exe, ['status'], { cwd })", 1],
    ["const exe = gitExecutable(cwd)\nspawnSync(exe, ['status'], { cwd, timeout: 5_000, killSignal: 'SIGKILL' })", 0],
    ["spawnSync('npm', ['ci'], { cwd })", 0],
    ["spawn('git', ['status'], { detached: true })", 0],
    ["spawnSync('git', ['status'], { cwd, timeout: 0, killSignal: 'SIGKILL' })", 1],
    ["spawnSync('git', ['status'], { cwd, timeout: undefined, killSignal: 'SIGKILL' })", 1],
    ["import { spawnSync as run } from 'node:child_process'\nrun('git', ['status'], { cwd })", 1],
    ["import { spawnSync as run } from 'node:child_process'\nrun('git', ['status'], { cwd, timeout: 5_000, killSignal: 'SIGKILL' })", 0],
    ["import * as cp from 'node:child_process'\ncp.spawnSync('git', ['status'], { cwd })", 1],
    ["import * as cp from 'node:child_process'\ncp.spawnSync('git', ['status'], { cwd, timeout: 5_000, killSignal: 'SIGKILL' })", 0],
    ["execFileSync('git', ['rev-parse', 'HEAD'], { timeout: 5_000 })", 1],
    ["import { spawnSync as run } from 'node:child_process'\nrun('npm', ['ci'], { cwd })", 0],
    ["function runGitProbe(executable, args) {\n  const command = grouped ? '/bin/sh' : executable\n  return spawnSync(command, args, { cwd })\n}", 1],
    ["function runGitProbe(executable, args) {\n  const command = grouped ? '/bin/sh' : executable\n  return spawnSync(command, args, { cwd, timeout: bound(), killSignal: 'SIGKILL' })\n}", 0],
    ["const runGit = (exe, args) => spawnSync(exe, args, { cwd })", 1],
    ["function legitimate(exe, args) {\n  return spawnSync(exe, args, { cwd })\n}", 0],
    ["// spawnSync('git', ['status'])\nconst x = 1", 0],
  ])('the scan finds %s to have %i unbounded git start(s)', (source, expected) => {
    expect(unboundedGitStarts(source, 'fixture.mjs')).toHaveLength(expected)
  })
})
