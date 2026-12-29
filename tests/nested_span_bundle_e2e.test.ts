/** A deeply nested ABL file is indexed through the built CLI and each routine reads back whole, the outermost from source because its stored body is elided. */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runBundle, tgIsolatedEnv } from './helpers/bundle.js'

// HAND-DERIVED: nested PROCEDURE blocks written from the ABL block rule (a colon header opens a block, END PROCEDURE closes one); names and line numbers counted from the generator below.
const DEPTH = 2000
const tempDirs = new Set<string>()

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  tempDirs.clear()
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.add(dir)
  return dir
}

describe('deeply nested ABL procedures through the built bundle', () => {
  it('reads the innermost and the outermost routine back whole', () => {
    const repo = tempDir('tg-nested-span-repo-')
    const opens = Array.from({ length: DEPTH }, (_, k) => `PROCEDURE p${k}:`)
    fs.writeFileSync(path.join(repo, 'nest.p'), `${opens.join('\n')}\n${'END PROCEDURE.\n'.repeat(DEPTH)}`)
    fs.writeFileSync(path.join(repo, 'plain.p'), 'PROCEDURE only:\n  DISPLAY "x".\nEND PROCEDURE.\n\nPROCEDURE after:\n  DISPLAY "y".\nEND PROCEDURE.\n')
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    const dataBase = tempDir('tg-nested-span-data-')
    const run = (args: string[]) => runBundle(args, { cwd: repo, env: tgIsolatedEnv(dataBase) })

    const indexed = run(['index', repo])
    expect(indexed.status, indexed.stderr).toBe(0)

    const inner = run(['read', `nest.p::p${DEPTH - 1}`])
    expect(inner.status, inner.stderr).toBe(0)
    expect(inner.stdout).toContain(`PROCEDURE p${DEPTH - 1}:\nEND PROCEDURE.`)

    const outer = run(['read', 'nest.p::p0'])
    expect(outer.status, outer.stderr).toBe(0)
    expect(outer.stdout).toContain('PROCEDURE p0:\nPROCEDURE p1:')
    expect(outer.stdout.split('END PROCEDURE.').length - 1).toBe(DEPTH)

    const plain = run(['read', 'plain.p::only'])
    expect(plain.status, plain.stderr).toBe(0)
    expect(plain.stdout).toContain('DISPLAY "x".')
    expect(plain.stdout).not.toContain('DISPLAY "y".')
  }, 90_000)
})
