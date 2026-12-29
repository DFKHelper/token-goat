// Provenance: HAND-DERIVED. The folder name `Acme, Inc` is an ordinary company-folder spelling with a comma and a space; the file contents and the expected names are written here, independently of the router.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runAnswer } from '../src/answer_router.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { captureStdout } from './helpers/capture-stdout.js'

let parent: string
let previousCwd: string

function ask(question: string): { out: string; err: string; code: number } {
  let err = ''
  const origErr = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    if (typeof chunk === 'string') err += chunk
    return true
  }) as typeof process.stderr.write
  let code = -1
  const out = captureStdout(() => {
    try {
      code = runAnswer({ question })
    } finally {
      process.stderr.write = origErr
    }
  })
  return { out, err, code }
}

beforeAll(() => {
  parent = mkdtempSync(join(tmpdir(), 'tg-answer-comma-'))
  const project = join(parent, 'Acme, Inc')
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, 'package.json'), '{"name":"acme"}\n')
  writeFileSync(join(project, 'src', 'widget.ts'), "import { helperZz } from './helper_zz.js'\nexport function widgetZzOne(): number {\n  return helperZz()\n}\n")
  writeFileSync(join(project, 'src', 'helper_zz.ts'), 'export function helperZz(): number {\n  return 1\n}\n')
  indexFileSync(normalizePath(join(project, 'src', 'widget.ts')))
  indexFileSync(normalizePath(join(project, 'src', 'helper_zz.ts')))
  previousCwd = process.cwd()
  process.chdir(project)
})

afterAll(() => {
  process.chdir(previousCwd)
  rmSync(parent, { recursive: true, force: true })
})

describe('answer in a project whose folder name holds a comma', () => {
  it('answers what-does-X-export without a read error for either half of the folder name', () => {
    const r = ask('what does widget.ts export')
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('widgetZzOne')
  })

  it('answers the imports of a file without a read error for either half of the folder name', () => {
    const r = ask('widget.ts imports')
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('helper_zz')
  })
})
