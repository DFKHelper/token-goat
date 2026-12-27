// log without a ref maps the function's lines to HEAD before git reads them, so inserted lines no longer point git at another function. Provenance: HAND-DERIVED line layout, real git.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runLog } from '../src/read_git.js'
import { captureStdout } from './helpers/capture-stdout.js'
import { spyOnWrite } from './setup/spy-stdio.js'

const TARGET = ['export function fnTarget() {', '  return 1', '}', ''].join('\n')
const OTHER = (a: number): string => ['export function fnOther() {', `  const a = ${a}`, '  const b = 2', '  return a + b', '}', ''].join('\n')
const NEW_FN = ['export function fnNew() {', '  return 3', '}', ''].join('\n')
let root: string
let file: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'tg-logmap-'))
  file = join(root, 'a.ts')
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd: root, stdio: 'ignore' })
  }
  git('init')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'user.name', 'Fixture')
  git('config', 'gc.auto', '0')
  writeFileSync(file, `${TARGET}\n${OTHER(1)}`)
  git('add', '-A')
  git('commit', '-m', 'first commit')
  writeFileSync(file, `${TARGET}\n${OTHER(11)}`)
  git('commit', '-am', 'second commit edits fnOther only')
  // Four uncommitted lines above fnTarget push it onto the lines fnOther held in HEAD.
  writeFileSync(file, `// pad 1\n// pad 2\n// pad 3\n// pad 4\n${TARGET}\n${OTHER(11)}\n${NEW_FN}`)
  indexFileSync(normalizePath(file))
})

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

describe('log without a ref', () => {
  it('follows fnTarget to where HEAD had it, not to the lines it sits on now', () => {
    const out = captureStdout(() => runLog({ spec: `${file}::fnTarget`, projectRoot: root }))
    expect(out).toContain('first commit')
    expect(out, 'the history of the function now on those lines in HEAD was printed').not.toContain('second commit')
  })

  it('says a function that is not in HEAD yet has no history, and prints no other history', () => {
    const err: string[] = []
    const spy = spyOnWrite(process.stderr, err)
    let out: string
    try {
      out = captureStdout(() => {
        expect(runLog({ spec: `${file}::fnNew`, projectRoot: root })).toBe(1)
      })
    } finally {
      spy.mockRestore()
    }
    expect(out).not.toContain('commit')
    expect(err.join('')).toMatch(/fnNew.*not in.*HEAD/)
  })
})
