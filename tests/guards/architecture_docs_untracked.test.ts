/** The architecture documentation engine sees a new module before git tracks it: the plain check and --write count it and say so, the staged check judges only the index, and an ignored file stays unseen. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

import { engine, gitOut, synced, useArchDocFixtures } from '../helpers/arch_docs_fixture.js'

useArchDocFixtures()

// FIXTURE PROVENANCE. HAND-DERIVED: the module text and the expected wording come from the contract in the task, not from the engine's output.
const C_TS = '/** Gamma module, new and not yet added. */\nexport const gamma3 = 3\n'

function withUntracked(): string {
  const { dir } = synced()
  gitOut(dir, ['add', '.'])
  fs.writeFileSync(path.join(dir, 'src', 'c.ts'), C_TS)
  return dir
}

describe('sync-arch-docs sees an untracked module', () => {
  it('names it in the plain check and counts it as drift', () => {
    const dir = withUntracked()
    const result = engine(dir, '--check')
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('error: src/c.ts: undocumented module (untracked, not yet added to git), run --write\n')
  })

  it('counts it in --write, names it, and a later check is in sync', () => {
    const dir = withUntracked()
    const written = engine(dir, '--write')
    expect(written.status).toBe(0)
    expect(written.stderr).toContain('info: untracked module counted: src/c.ts')
    expect(fs.readFileSync(path.join(dir, 'ARCH.md'), 'utf8')).toContain('src/c.ts')
    expect(engine(dir, '--check').status).toBe(0)
  })

  it('leaves the staged check as it was: it judges only what is staged', () => {
    const dir = withUntracked()
    expect(engine(dir, '--check', '--staged')).toMatchObject({ status: 0, stderr: '' })
  })

  it('judges the file as a staged module once it is added', () => {
    const dir = withUntracked()
    gitOut(dir, ['add', 'src/c.ts'])
    expect(engine(dir, '--check', '--staged').stderr).toBe('error: src/c.ts: undocumented module, run --write\n')
  })

  it('does not see an ignored file', () => {
    const { dir } = synced()
    fs.writeFileSync(path.join(dir, '.gitignore'), 'src/hidden.ts\n')
    fs.writeFileSync(path.join(dir, 'src', 'hidden.ts'), C_TS)
    gitOut(dir, ['add', '.gitignore'])
    expect(engine(dir, '--check')).toMatchObject({ status: 0, stderr: '' })
  })
})
