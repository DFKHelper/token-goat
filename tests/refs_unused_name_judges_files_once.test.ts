/** Regression: `refs` on a name nothing uses asked the read rules once per indexed symbol row, so the settings were loaded again for every row; the rules are now built once per call. Provenance: HAND-DERIVED, the files and the expected note are written here and the load counts are compared between two project sizes, not read off the code. */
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
      loads.count++
      return actual.loadConfig(...args)
    },
  }
})

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { runRefs } from '../src/read_refs.js'
import { clearModuleCaches } from '../src/reset.js'

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function quiet(fn: () => number): { code: number; stdout: string } {
  let stdout = ''
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stderr.write
  try {
    return { code: fn(), stdout }
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

/** Writes 2 files of `perFile` functions each, one naming `unusedZq` in a string, and indexes them; returns how often the config was loaded by one `refs` call on the unused name. */
function loadsFor(perFile: number): { loaded: number; stdout: string } {
  for (let i = 0; i < 2; i++) {
    const fns = Array.from({ length: perFile }, (_, k) => `export function fn${i}x${k}(): number { return ${k} }`)
    fs.writeFileSync(path.join(root, `f${i}.ts`), `export function a${i}(): string { return 'unusedZq' }\n${fns.join('\n')}\n`)
  }
  fs.writeFileSync(path.join(root, 'defs.ts'), 'export function unusedZq(): number { return 0 }\n')
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: root })
  for (const f of fs.readdirSync(root).filter((n) => n.endsWith('.ts'))) indexFileSync(path.join(root, f), globalDbPath())
  loads.count = 0
  const r = quiet(() => runRefs({ spec: 'unusedZq' }))
  expect(r.code).toBe(1)
  return { loaded: loads.count, stdout: r.stdout }
}

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refs-judge-')))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
  clearModuleCaches()
})

describe('refs on a name nothing uses', () => {
  it('still names the text match and loads the config the same number of times for 1 symbol per file as for 30', () => {
    const small = loadsFor(1)
    expect(small.stdout).toContain('text match')
    fs.rmSync(root, { recursive: true, force: true })
    closeAllDbs()
    clearModuleCaches()
    fs.mkdirSync(root, { recursive: true })
    const large = loadsFor(30)
    expect(large.stdout).toContain('text match')
    expect(large.loaded).toBe(small.loaded)
  })
})
