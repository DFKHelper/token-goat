/** Regression: dead, callers, todo and the text search channel built the read-rule check again for every file they judged, so each file cost another load of the settings; one call now builds it once per sweep. Provenance: HAND-DERIVED, the files are written here and the load counts of a small and a large project are compared with each other, not read off the code. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConfigModule from '../src/config.js'

const loads = vi.hoisted(() => ({ count: 0 }))

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>()
  return {
    ...actual,
    loadConfig: (...args: Parameters<typeof actual.loadConfig>) => {
      // Only the loads the read-rule check makes for a sweep count: readFileText judges its own file again by design, and redaction loads the config for each text it cleans.
      const stack = new Error('config load').stack ?? ''
      if (stack.includes('judgeFor') && !stack.includes('readFileText')) loads.count++
      return actual.loadConfig(...args)
    },
  }
})

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCallers } from '../src/graph_commands.js'
import { runDead } from '../src/graph_inspection.js'
import { indexFileSync } from '../src/parser.js'
import { clearModuleCaches } from '../src/reset.js'
import { searchTextChannel } from '../src/search/parallel_search.js'
import { cmdTodo } from '../src/text_todo.js'

const SMALL = 2
const LARGE = 12

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function quiet<T>(fn: () => T): T {
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = (() => true) as typeof process.stdout.write
  process.stderr.write = (() => true) as typeof process.stderr.write
  try {
    return fn()
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

/** A fresh git project of `count` files, each indexed, built by `body(i)`, with `target` defined in a file of its own. */
function project(count: number, body: (i: number) => string): void {
  closeAllDbs()
  clearModuleCaches()
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'defs.ts'), 'export function target(): number {\n  return 1\n}\n')
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(root, `f${i}.ts`), body(i))
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: root })
  for (const f of fs.readdirSync(root).filter((n) => n.endsWith('.ts'))) indexFileSync(path.join(root, f), globalDbPath())
  loads.count = 0
}

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-judge-sweep-')))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
  clearModuleCaches()
})

describe('a sweep over many files loads the settings the same number of times as one over few', () => {
  it('dead', () => {
    const measure = (n: number): number => {
      project(n, (i) => `export function lonely${i}(): number {\n  return ${i}\n}\n`)
      expect(quiet(() => runDead({ json: true }))).toBe(0)
      return loads.count
    }
    const small = measure(SMALL)
    expect(measure(LARGE)).toBe(small)
  })

  it('callers, for the total of a cut answer', () => {
    const measure = (n: number): number => {
      project(n, (i) => `import { target } from './defs'\nexport function use${i}(): number {\n  return target()\n}\n`)
      expect(quiet(() => runCallers({ symbol: 'target', limit: 1 }))).toBe(0)
      return loads.count
    }
    const small = measure(SMALL)
    expect(measure(LARGE)).toBe(small)
  })

  it('todo', () => {
    const measure = (n: number): number => {
      project(n, (i) => `// TODO: item ${i}\nexport const v${i} = ${i}\n`)
      quiet(() => cmdTodo([root], { json: true }))
      return loads.count
    }
    const small = measure(SMALL)
    expect(measure(LARGE)).toBe(small)
  })

  it('the text search channel', async () => {
    const measure = async (n: number): Promise<number> => {
      project(n, (i) => `export const word${i} = 'needleZq'\n`)
      const found = await searchTextChannel('needleZq', 50, root)
      expect(found.hits.length).toBeGreaterThan(0)
      return loads.count
    }
    const small = await measure(SMALL)
    expect(await measure(LARGE)).toBe(small)
  })
})
