/** Two calls of the same name on one line (`Promise.all([db.close(), queue.close()])`) are one reference row, recorded at the first call, so the typed tier checked only that call and dropped the row for the class that owns the second. It now checks every identifier of that name on the line and drops the row only when none of them binds to the definition. Provenance: HAND-DERIVED. Which class owns each call follows from the declared parameter types in the fixture text, independent of the code under test; the command rows drive the real index path (indexFileSync writes the rows, runRefs and runCallers read them) with no mocks. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { runCallers } from '../src/graph_commands.js'
import type { RefEntry } from '../src/parser_types.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRefs } from '../src/read_refs.js'
import { resolveTypedRefs, type ResolveTypedRefsInput } from '../src/ts_refs.js'

const DB = ['export class Db {', '  close(): void {', '  }', '  $close(): void {', '  }', '  closeAll(): void {', '  }', '}', ''].join('\n')
const QUEUE = ['export class Queue {', '  close(): void {', '  }', '  $close(): void {', '  }', '  closeAll(): void {', '  }', '}', ''].join('\n')

const SHUTDOWN = [
  "import { Db } from './db'",
  "import { Queue } from './queue'",
  'export function shutdown(db: Db, queue: Queue): Promise<unknown[]> {',
  '  return Promise.all([db.close(), queue.close()])',
  '}',
  'export function shutdownCash(db: Db, queue: Queue): Promise<unknown[]> {',
  '  return Promise.all([db.$close(), queue.$close()])',
  '}',
  'export function shutdownLonger(db: Db, queue: Queue): Promise<unknown[]> {',
  '  return Promise.all([db.closeAll(), queue.close()])',
  '}',
  'export function shutdownTextOnly(db: Db): string {',
  "  const label = 'close'; /* queue.close() */ db.close(); return label",
  '}',
  '',
].join('\n')

function colOf(text: string, line: number, needle: string): number {
  const target = text.split('\n')[line - 1] ?? ''
  const idx = target.indexOf(needle)
  if (idx === -1) throw new Error(`'${needle}' not found on line ${line}: ${target}`)
  return idx
}

function row(file: string, name: string, line: number, col: number): RefEntry {
  return { filePath: file, name, line, col, context: '' }
}

describe('resolveTypedRefs checks every identifier of the name on the line', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shared-line-'))
    fs.writeFileSync(path.join(dir, 'db.ts'), DB)
    fs.writeFileSync(path.join(dir, 'queue.ts'), QUEUE)
    fs.writeFileSync(path.join(dir, 'use.ts'), SHUTDOWN)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function resolve(defFile: string, name: string, defLine: number, candidates: RefEntry[]): RefEntry[] | null {
    const input: ResolveTypedRefsInput = { defFile: path.join(dir, defFile), defLineStart: defLine, defLineEnd: defLine + 1, symbolName: name, candidates }
    return resolveTypedRefs(input)
  }

  it.each([
    ['close', 4, 'db.close', 2, 'queue.close'],
    ['$close', 7, 'db.$close', 4, 'queue.$close'],
    ['close', 10, 'db.closeAll', 2, 'queue.close'],
  ])('keeps the row for the second call of %s on line %i for the class that owns it', (name, line, first, defLine) => {
    const candidate = row(path.join(dir, 'use.ts'), name, line, colOf(SHUTDOWN, line, first))
    expect(resolve('queue.ts', name, defLine, [candidate])).toEqual([candidate])
  })

  it.each([
    ['close', 4, 'db.close', 2],
    ['$close', 7, 'db.$close', 4],
  ])('keeps the row for the first call of %s on line %i for the class that owns it', (name, line, first, defLine) => {
    const candidate = row(path.join(dir, 'use.ts'), name, line, colOf(SHUTDOWN, line, first))
    expect(resolve('db.ts', name, defLine, [candidate])).toEqual([candidate])
  })

  it('still drops the row when no call of the name on the line is the definition', () => {
    const candidate = row(path.join(dir, 'use.ts'), 'close', 13, colOf(SHUTDOWN, 13, 'db.close'))
    expect(resolve('queue.ts', 'close', 2, [candidate])).toEqual([])
  })

  it('does not take a longer name, a string or a comment for a call of the name', () => {
    const longer = row(path.join(dir, 'use.ts'), 'close', 10, colOf(SHUTDOWN, 10, 'db.closeAll'))
    expect(resolve('db.ts', 'close', 2, [longer])).toEqual([])
  })
})

describe('refs and callers list the second call on a shared line', () => {
  let root: string
  let cwdSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shared-line-cmd-')))
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
    for (const [name, text] of [['db.ts', DB], ['queue.ts', QUEUE], ['use.ts', SHUTDOWN]] as const) {
      const file = normalizePath(path.join(root, name))
      fs.writeFileSync(file, text)
      indexFileSync(file)
    }
  })

  afterEach(() => {
    cwdSpy.mockRestore()
    closeAllDbs()
    fs.rmSync(root, { recursive: true, force: true })
  })

  function capture(fn: () => number): { code: number; stdout: string } {
    let stdout = ''
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout += String(chunk)
      return true
    })
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      return { code: fn(), stdout }
    } finally {
      out.mockRestore()
      err.mockRestore()
    }
  }

  it.each(['db.ts::Db.close', 'queue.ts::Queue.close'])('refs %s lists shutdown, which calls both', (spec) => {
    const { code, stdout } = capture(() => runRefs({ spec, projectRoot: root, json: true }))
    expect(code).toBe(0)
    const items = (JSON.parse(stdout) as { items: Array<{ line: number; context: string }> }).items
    expect(items.filter((i) => i.line === 4).map((i) => i.context)).toEqual(['shutdown'])
  })

  it.each(['db.ts::Db.close', 'queue.ts::Queue.close'])('callers %s lists shutdown, which calls both', (spec) => {
    const [file, name] = spec.split('::') as [string, string]
    const { code, stdout } = capture(() => runCallers({ symbol: `${normalizePath(path.join(root, file))}::${name}`, json: true }))
    expect(code).toBe(0)
    const items = (JSON.parse(stdout) as { items: Array<{ caller: string }> }).items
    expect(items.map((i) => i.caller)).toContain('shutdown')
  })
})
