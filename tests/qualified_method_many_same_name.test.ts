// Regression: `read`, `brief` and `refs` said `Symbol ... not found` for a `file::Class.method` whose method name is defined in more than ten classes of the same file. findSymbolCandidates capped the name lookup at ten rows before the qualifier narrowed it, so the one matching class fell outside the page. Provenance: HAND-DERIVED. The fixture is twelve classes with an `area` method followed by `Target.area`, so the target is the thirteenth row in line order, independent of the code under test.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { runBriefCore } from '../src/read_brief.js'
import { runRead } from '../src/read_commands.js'
import { runRefs } from '../src/read_refs.js'

// Each area body is long enough that the thirteen together pass the 80 lines `read` prints for an ambiguous name, so the pick list is what these rows exercise.
const PAD = '    // padding\n'.repeat(6)
const OTHERS =Array.from({ length: 12 }, (_, i) => `class Other${i} {\n  area(): number {\n${PAD}    return ${i}\n  }\n}\n`).join('')
const SHAPES = `${OTHERS}export class Target {\n  area(): number { return 99 }\n}\nexport function useTarget(t: Target) { return t.area() }\n`

let dir: string
let origCwd: string

beforeEach(() => {
  origCwd = process.cwd()
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-many-same-name-')))
  fs.writeFileSync(path.join(dir, 'shapes.ts'), SHAPES)
  indexFileSync(path.join(dir, 'shapes.ts'), globalDbPath())
  process.chdir(dir)
})

afterEach(() => {
  process.chdir(origCwd)
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('file::Class.method when the method name repeats past the first page', () => {
  it('read serves Target.area, the thirteenth area row in the file', () => {
    const r = runRead({ spec: 'shapes.ts::Target.area', projectRoot: dir })
    expect(r.text).not.toContain('not found')
    expect(r.code).toBe(0)
    expect(r.text).toContain('return 99')
    expect(r.text).not.toContain('return 11')
  })

  it('a bare name counts every definition and prints a capped pick list', () => {
    const r = runRead({ spec: 'shapes.ts::area', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text).toContain('13 definitions match')
    expect(r.text).not.toContain('10 definitions match')
    expect(r.text).toContain('... 3 more')
  })

  it('brief resolves Target.area past the first page', () => {
    const r = runBriefCore({ spec: 'shapes.ts::Target.area', projectRoot: dir })
    expect(r.text).not.toContain('not found')
    expect(r.code).toBe(0)
  })

  it('refs --callers resolves Target.area and finds its caller', () => {
    let stdout = ''
    let stderr = ''
    const outW = process.stdout.write.bind(process.stdout)
    const errW = process.stderr.write.bind(process.stderr)
    process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
    process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write
    let code: number
    try {
      code = runRefs({ spec: 'shapes.ts::Target.area', callers: true, projectRoot: dir, json: true })
    } finally {
      process.stdout.write = outW
      process.stderr.write = errW
    }
    expect(stderr).not.toContain('not found')
    expect(code).toBe(0)
    expect((JSON.parse(stdout) as { items: Array<{ line: number }> }).items.map((i) => i.line)).toEqual([136])
  })
})
