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
const READS_STDIN = /process\.stdin|readFileSync\(0|for await \(/
const SYNC_SPAWNS = new Set(['spawnSync', 'execFileSync', 'execSync'])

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
  return pinnedPopulation({ what: 'test files writing to a child process stdin', items, floor: 5, mustInclude: ['native_hook_install_e2e.test.ts', 'hook_server.test.ts', 'helpers/matrix_cases.ts', 'helpers/batch-cli.ts'] })
}

/** Every test source that imports child_process, pinned so the stub scan cannot pass on an emptied directory walk. */
function childProcessTests(): readonly string[] {
  const items = sourcesUnder(TESTS).filter((f) => CHILD_PROCESS.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(TESTS, f).split(path.sep).join('/'))
  return pinnedPopulation({ what: 'test files importing child_process', items, floor: 20, mustInclude: ['cli_doctor.test.ts', 'install_copilot_cli.test.ts', 'native_hook_conformance.test.ts'] })
}

/** True when the call's options object carries an `input` key, so the child reads its stdin from the synchronous hand-off. */
function handsStdinSync(sf: ts.SourceFile): boolean {
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
      const bag = node.arguments.find(ts.isObjectLiteralExpression)
      if (SYNC_SPAWNS.has(name) && bag?.properties.some((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText(sf) === 'input')) found = true
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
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

/** Lines of every string or template literal that prints from a child script without reading stdin, in a test that imports a synchronous hand-off module. */
function unreadStubLines(file: string, src: string, handOffs: ReadonlySet<string>): number[] {
  const imported = [...src.matchAll(IMPORT)].map((m) => path.resolve(path.dirname(file), m[1] ?? '').replace(/\.js$/, ''))
  if (!imported.some((t) => handOffs.has(t)) || writesAreHandled(src)) return []
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(sf)
      if (PRINTS.test(text) && !READS_STDIN.test(text)) lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return lines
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

  // limit: test-side sync input: spawns (about 24 files) unscanned; revisit-when: a stub there fails with EPIPE
  it('each stub in a test that imports a synchronous stdin hand-off reads stdin to EOF before replying, so an early exit cannot raise EPIPE', () => {
    const handOffs = syncHandOffModules()
    const offenders = childProcessTests().flatMap((f) => {
      const file = path.join(TESTS, f)
      return unreadStubLines(file, fs.readFileSync(file, 'utf8'), handOffs).map((line) => `${f}:${line}`)
    })
    expect(offenders).toEqual([])
  })

  it('flags a non-reading stub only in a test that imports a synchronous hand-off, so the stub scan above cannot pass vacuously', () => {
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
    expect(flagged(`${imp}${stub}child.stdin!.on('error', () => undefined)\nchild.stdin!.end('{}')\n`)).toEqual([])
    expect(flagged(`${imp}const s = 'x'\nconst t = \`process.stdout.write(\${s})\`\n`)).toEqual([3])
  })
})
