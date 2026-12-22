import * as fs from 'node:fs'
import * as path from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const TESTS = path.resolve(import.meta.dirname, '..')
const SRC = path.resolve(import.meta.dirname, '../../src')
const WRITE = /\b(\w+)\.stdin[?!]?\.(?:write|end)\(/g
const CHILD_PROCESS = /from '(?:node:)?child_process'/
const IMPORT = /from '(\.\.?\/[^']+)'/g
const PRINTS = /process\.stdout\.write\(|console\.log\(/
const READS_STDIN = /process\.stdin|readFileSync\(0|for await \(|\bcat\b|findstr|\bread\b/
const SHELL_ECHO = /\becho\b/
const SYNC_SPAWNS = new Set(['spawnSync', 'execFileSync', 'execSync'])
const SYNC_NO_PAYLOAD_STDIO = new Set(['ignore', 'inherit'])

function sourcesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name.startsWith('.') || e.name === 'fixtures' || e.name === 'node_modules' ? [] : sourcesUnder(p)
    return e.name.endsWith('.ts') && p !== import.meta.filename ? [p] : []
  })
}

/** Every test source that spawns a child process and writes to its stdin, pinned so a moved directory or a renamed import cannot empty the scan and leave it passing. */
function writerFiles(): readonly string[] {
  const items = sourcesUnder(TESTS).filter((f) => {
    const src = fs.readFileSync(f, 'utf8')
    return CHILD_PROCESS.test(src) && /\.stdin[?!]?\.(?:write|end)\(/.test(src)
  }).map((f) => path.relative(TESTS, f).split(path.sep).join('/'))
  return pinnedPopulation({ what: 'test files writing to a child process stdin', items, floor: 5, mustInclude: ['native_hook_install_e2e.test.ts', 'helpers/hook_server_sandbox.ts', 'helpers/matrix_cases.ts', 'helpers/batch-cli.ts'] })
}

/** Every test source that imports child_process, pinned so the stub scan cannot pass on an emptied directory walk. */
function childProcessTests(): readonly string[] {
  const items = sourcesUnder(TESTS).filter((f) => CHILD_PROCESS.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(TESTS, f).split(path.sep).join('/'))
  return pinnedPopulation({ what: 'test files importing child_process', items, floor: 20, mustInclude: ['cli_doctor.test.ts', 'install_copilot_cli.test.ts', 'native_hook_conformance.test.ts'] })
}

/** True when the call's options object carries an `input` key, so the child reads its stdin from the synchronous hand-off. */
function handsStdinSync(sf: ts.SourceFile): boolean {
  return stdinPayloadCalls(sf).length > 0
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression
  return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
}

function hasOption(bag: ts.ObjectLiteralExpression, key: string, sf: ts.SourceFile): boolean {
  return bag.properties.some((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText(sf) === key)
}

/** True when the call's stdio names stdin `ignore` or `inherit`, so its child is not handed a payload by shape. */
function namesNoPayloadStdin(bag: ts.ObjectLiteralExpression, sf: ts.SourceFile): boolean {
  const prop = bag.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'stdio')
  if (!prop) return false
  const first = ts.isArrayLiteralExpression(prop.initializer) ? prop.initializer.elements[0] : prop.initializer
  return first !== undefined && ts.isStringLiteral(first) && SYNC_NO_PAYLOAD_STDIO.has(first.text)
}

/** The synchronous spawns that hand the child a payload: an `input:` option, unless the call names stdin ignore or inherit. */
function stdinPayloadCalls(sf: ts.SourceFile): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && SYNC_SPAWNS.has(calleeName(node))) {
      const bag = node.arguments.find(ts.isObjectLiteralExpression)
      if (bag && hasOption(bag, 'input', sf) && !namesNoPayloadStdin(bag, sf)) calls.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return calls
}

/** The src modules that hand a child its stdin synchronously, pinned so a moved src directory cannot empty the set and pass vacuously. */
function syncHandOffModules(): ReadonlySet<string> {
  const items = sourcesUnder(SRC).filter((f) => handsStdinSync(ts.createSourceFile(f, fs.readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true))).map((f) => path.relative(SRC, f).split(path.sep).join('/'))
  const pinned = pinnedPopulation({ what: 'src modules handing stdin to a child synchronously', items, floor: 2, mustInclude: ['cli_doctor.ts', 'hook_selftest.ts'] })
  return new Set(pinned.map((rel) => path.join(SRC, rel).replace(/\.ts$/, '')))
}

/** Every receiver in `src` that writes to a child process's stdin without a stdin 'error' listener in the same file; a file that never imports child_process writes to an in-memory stream instead and is skipped. */
function unguardedWriters(src: string): string[] {
  if (!CHILD_PROCESS.test(src)) return []
  const receivers = new Set([...src.matchAll(WRITE)].map((m) => m[1]))
  return [...receivers].filter((r) => !new RegExp(`\\b${r}\\.stdin[?!]?\\.on\\(['"]error['"]`).test(src))
}

// Exempt by shape: every stdin writer in the file has an 'error' listener, so an EPIPE is handled.
function writesAreHandled(src: string): boolean {
  const receivers = [...src.matchAll(WRITE)].map((m) => m[1] ?? '')
  return receivers.length > 0 && receivers.every((r) => new RegExp(`\\b${r}\\.stdin[?!]?\\.on\\(['"]error['"]`).test(src))
}

/** Whether a call sits inside a stdin 'end' listener or a `for await` loop, where the input has already ended. */
function endsInputListener(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p !== undefined; p = p.parent) {
    if (ts.isForOfStatement(p) && p.awaitModifier !== undefined) return true
    const [event] = ts.isCallExpression(p) ? p.arguments : []
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && ['on', 'once'].includes(p.expression.name.text) && event !== undefined && ts.isStringLiteral(event) && event.text === 'end') return true
  }
  return false
}

/** Whether a stub script calls `process.exit` before its stdin ends: outside an 'end' listener or a `for await` loop, and before any synchronous read of fd 0 or /dev/stdin, which reads to EOF. A template with substitutions is not parsed, so any `process.exit(` in it counts. */
function exitsBeforeInputEnds(node: ts.Node, sf: ts.SourceFile): boolean {
  if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) return /process\.exit\(/.test(node.getText(sf))
  const script = ts.createSourceFile('stub.js', node.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const exits: ts.CallExpression[] = []
  const syncReads: number[] = []
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(script)
      if (callee === 'process.exit') exits.push(n)
      if (/readFileSync$/.test(callee) && /^(0|['"]\/dev\/stdin['"])$/.test(n.arguments[0]?.getText(script) ?? '')) syncReads.push(n.getEnd())
    }
    ts.forEachChild(n, visit)
  }
  visit(script)
  return exits.some((exit) => !endsInputListener(exit) && !syncReads.some((end) => end <= exit.getStart(script)))
}

/** Lines of every string or template literal that prints from a child script without reading stdin, or that exits before its stdin ends, in a test that imports a synchronous hand-off module. */
function unreadStubLines(file: string, src: string, handOffs: ReadonlySet<string>): number[] {
  const imported = [...src.matchAll(IMPORT)].map((m) => path.resolve(path.dirname(file), m[1] ?? '').replace(/\.js$/, ''))
  if (!imported.some((t) => handOffs.has(t)) || writesAreHandled(src)) return []
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(sf)
      if (PRINTS.test(text) && (!READS_STDIN.test(text) || exitsBeforeInputEnds(node, sf))) lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return lines
}

/** Every test source that hands a child a synchronous stdin payload, pinned so the payload scan cannot pass on an emptied walk. */
function payloadTests(): readonly string[] {
  const items = sourcesUnder(TESTS).filter((f) => {
    const src = fs.readFileSync(f, 'utf8')
    return /\b(?:spawnSync|execFileSync|execSync)\(/.test(src) && /\binput:/.test(src) && handsStdinSync(ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true))
  }).map((f) => path.relative(TESTS, f).split(path.sep).join('/'))
  return pinnedPopulation({ what: 'test files handing a child a synchronous stdin payload', items, floor: 80, mustInclude: ['bridges/shims.test.ts', 'install_grok.test.ts', 'hook_command_guard_forms.test.ts'] })
}

type PayloadCall = { readonly args: readonly ts.Expression[]; readonly names: ReadonlySet<string> }

/** The name a literal is bound to: a `const` initializer, or the second argument of a `writeFileSync` to a bare path name. */
function boundName(lit: ts.Node): string | undefined {
  const parent = lit.parent
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.initializer === lit) return parent.name.text
  if (ts.isCallExpression(parent) && calleeName(parent) === 'writeFileSync' && parent.arguments[1] === lit) {
    const target = parent.arguments[0]
    return target !== undefined && ts.isIdentifier(target) ? target.text : undefined
  }
  return undefined
}

/** Stub literals in one test file that a synchronous stdin payload reaches: written inside the call's arguments, or bound to a name they use. */
function stubsGivenPayloadLines(file: string, src: string): number[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const reached: PayloadCall[] = stdinPayloadCalls(sf).map((call) => {
    const args = call.arguments.filter((a) => !ts.isObjectLiteralExpression(a))
    const names = new Set<string>()
    const collect = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) names.add(node.text)
      ts.forEachChild(node, collect)
    }
    args.forEach((a) => collect(a))
    return { args, names }
  })
  const declared = declarationCounts(sf)
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(sf)
      if ((PRINTS.test(text) || SHELL_ECHO.test(text)) && (!READS_STDIN.test(text) || exitsBeforeInputEnds(node, sf)) && reachedBy(node, reached, declared)) lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return lines
}

/** How many times each variable or parameter name is declared in the file; a name declared twice resolves to a scope the text does not settle. */
function declarationCounts(sf: ts.SourceFile): Map<string, number> {
  const counts = new Map<string, number>()
  const visit = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) counts.set(node.name.text, (counts.get(node.name.text) ?? 0) + 1)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return counts
}

/** Inline stubs always link; a bound stub links only to a payload call that uses its name, and only when that name is declared once in the file. */
function reachedBy(lit: ts.Node, reached: readonly PayloadCall[], declared: ReadonlyMap<string, number>): boolean {
  if (reached.length === 0) return false
  const inline = reached.some((r) => r.args.some((a) => a.pos <= lit.pos && lit.end <= a.end))
  const bound = boundName(lit)
  return inline || (bound !== undefined && declared.get(bound) === 1 && reached.some((r) => r.names.has(bound)))
}

// Provenance: CAPTURE, CI run 37043944974 (test-linux shard 3, commit d6e16bcb): every test passed, yet the run failed on two uncaught `Error: write EPIPE` thrown from `child.stdin.end(...)` at tests/native_hook_install_e2e.test.ts:197, because a hook child that exits before reading its stdin makes the pending write fail and an EventEmitter error with no listener is thrown at the process. The exit code and stdout each case asserts on already report a child that died early, so the write error is noise that only a listener keeps from failing an otherwise green run.
describe('child process stdin writes in tests', () => {
  it('each has an error listener, so a child that exits before reading cannot fail the run with EPIPE', () => {
    const offenders = writerFiles().flatMap((f) => unguardedWriters(fs.readFileSync(path.join(TESTS, f), 'utf8')).map((r) => `${f}: ${r}.stdin`))
    expect(offenders).toEqual([])
  })

  it('flags an unguarded writer and accepts a guarded one, so the scan above cannot pass vacuously', () => {
    const spawned = "import { spawn } from 'node:child_process'\nconst child = spawn('x')\n"
    expect(unguardedWriters(`${spawned}child.stdin.end('{}')\n`)).toEqual(['child'])
    expect(unguardedWriters(`${spawned}child.stdin.on('error', () => undefined)\nchild.stdin.end('{}')\n`)).toEqual([])
    expect(unguardedWriters("const h = new PassThrough()\nh.stdin.write('x')\n")).toEqual([])
    expect(unguardedWriters(`${spawned}proc.stdin?.write('x')\n`)).toEqual(['proc'])
    expect(unguardedWriters(`${spawned}proc.stdin?.on('error', () => undefined)\nproc.stdin?.write('x')\n`)).toEqual([])
    expect(unguardedWriters(`${spawned}child.stdin!.on("error", () => undefined)\nchild.stdin!.end()\n`)).toEqual([])
  })

  it('each stub in a test that imports a synchronous stdin hand-off reads stdin to EOF before replying, so an early exit cannot raise EPIPE', () => {
    const handOffs = syncHandOffModules()
    const offenders = childProcessTests().flatMap((f) => {
      const file = path.join(TESTS, f)
      return unreadStubLines(file, fs.readFileSync(file, 'utf8'), handOffs).map((line) => `${f}:${line}`)
    })
    expect(offenders).toEqual([])
  })

  it('flags a stub that does not read stdin or exits before it ends, only in a test that imports a synchronous hand-off, so the stub scan above cannot pass vacuously', () => {
    const handOffs = new Set([path.join(SRC, 'hook')])
    const file = path.join(TESTS, 'a.test.ts')
    const imp = "import { run } from '../src/hook.js'\n"
    const stub = "const script = \"process.stdout.write('{}')\"\n"
    const flagged = (src: string): number[] => unreadStubLines(file, src, handOffs)
    expect(flagged(`${imp}${stub}`)).toEqual([2])
    expect(flagged(`${imp}${stub}child.stdin!.end('{}')\n`)).toEqual([2])
    expect(flagged(stub)).toEqual([])
    expect(flagged(`import { run } from '../src/other.js'\n${stub}`)).toEqual([])
    expect(flagged(`${imp}const script = "process.stdin.resume(); process.stdout.write('{}')"\n`)).toEqual([])
    expect(flagged(`${imp}const script = "process.stdin.resume(); process.stdout.write('{}'); process.exit(0)"\n`), 'exits with stdin unread').toEqual([2])
    expect(flagged(`${imp}const script = "process.stdin.on('end', () => { process.stdout.write('{}'); process.exit(0) })"\n`), 'exits inside the end listener').toEqual([])
    expect(flagged(`${imp}const script = "const s = require('fs').readFileSync(0, 'utf8'); process.stdout.write(s); process.exit(0)"\n`), 'reads fd 0 to EOF before exiting').toEqual([])
    expect(flagged(`${imp}const script = "process.stdout.write('{}'); process.exit(0); process.stdin.resume()"\n`), 'exits before the stdin read it names').toEqual([2])
    expect(flagged(`${imp}${stub}child.stdin!.on('error', () => undefined)\nchild.stdin!.end('{}')\n`)).toEqual([])
    expect(flagged(`${imp}const s = 'x'\nconst t = \`process.stdout.write(\${s})\`\n`)).toEqual([3])
  })

  // limit: stubs reached via a helper or a re-declared name are unscanned; revisit-when: one fails with EPIPE
  it('each stub a test file hands a synchronous stdin payload reads stdin to EOF before replying, so an early exit cannot raise EPIPE', () => {
    const offenders = payloadTests().flatMap((f) => {
      const file = path.join(TESTS, f)
      return stubsGivenPayloadLines(file, fs.readFileSync(file, 'utf8')).map((line) => `${f}:${line}`)
    })
    expect(offenders).toEqual([])
  })

  it('flags a non-reading stub that a synchronous payload in the same file reaches, and passes the shapes that do not reach it', () => {
    const file = path.join(TESTS, 'a.test.ts')
    const reached = (...rows: string[]): number[] => stubsGivenPayloadLines(file, `${rows.join('\n')}\n`).map((line) => line - 1)
    const stub = "process.stdout.write('{}')"
    expect(reached(`const script = "${stub}"`, "spawnSync(process.execPath, ['-e', script], { input: '{}' })")).toEqual([0])
    expect(reached(`spawnSync(process.execPath, ['-e', "${stub}"], { input: '{}' })`)).toEqual([0])
    expect(reached("const stubPath = 'x.js'", `fs.writeFileSync(stubPath, "${stub}")`, 'spawnSync(process.execPath, [stubPath], { input: \'{}\' })')).toEqual([1])
    expect(reached("const script = \"echo '{}'\"", "spawnSync('sh', ['-c', script], { input: '{}' })")).toEqual([0])
    expect(reached(`const script = "process.stdin.resume(); ${stub}"`, "spawnSync(process.execPath, ['-e', script], { input: '{}' })")).toEqual([])
    expect(reached(`const script = "process.stdin.resume(); ${stub}; process.exit(0)"`, "spawnSync(process.execPath, ['-e', script], { input: '{}' })"), 'exits with the payload unread').toEqual([0])
    expect(reached("const script = \"cat >/dev/null; echo '{}'\"", "spawnSync('sh', ['-c', script], { input: '{}' })")).toEqual([])
    expect(reached(`const script = "${stub}"`, "spawnSync(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })")).toEqual([])
    expect(reached(`const script = "${stub}"`, "spawnSync(process.execPath, ['-e', script], { input: '{}', stdio: ['inherit', 'pipe', 'pipe'] })")).toEqual([])
    expect(reached(`const script = "${stub}"`, "spawnSync(process.execPath, ['-e', 'void 0'], { input: '{}' })")).toEqual([])
    expect(reached("const stubPath = 'x.js'", `fs.writeFileSync(opts.path, "${stub}")`, 'spawnSync(process.execPath, [stubPath], { input: \'{}\' })')).toEqual([])
    expect(reached(`const script = "${stub}"`, "const child = spawn(process.execPath, ['-e', script])", "child.stdin.end('{}')")).toEqual([])
    expect(reached(`const script = "${stub}"`, "spawnSync(process.execPath, ['-e', script], { input: '{}' })", "function other() { const script = 'x'; return script }")).toEqual([])
  })
})
