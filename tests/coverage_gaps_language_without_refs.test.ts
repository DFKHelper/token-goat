/** coverage-gaps leaves out a language whose index records no references, and says so, instead of listing all its functions as untested. */
// Provenance: CAPTURE. Run against the built bundle on a scratch project, `refs helper` found references from go, java, c, python, ruby and rust files and none from a lua file defining and calling `helper`; the fixture below repeats that shape.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCoverageGaps } from '../src/graph_analysis.js'
import { indexFileSync } from '../src/parser.js'

let home: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function run(fn: () => number): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

function put(rel: string, text: string): void {
  const full = path.join(home, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  indexFileSync(full, globalDbPath())
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-covgaps-lang-')))
  fs.writeFileSync(path.join(home, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
  put('src/covered.ts', 'export function coveredFnQ7(): number { return 1 }\n')
  put('src/gap.ts', 'export function gapFnQ7(): number { return 2 }\n')
  put('tests/covered.test.ts', "import { coveredFnQ7 } from '../src/covered.js'\nexport const t = coveredFnQ7()\n")
  put('util.lua', 'function luaGapFnQ7() return 1 end\nfunction luaCallerQ7() return luaGapFnQ7() end\n')
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('coverage-gaps and a language that records no references', () => {
  it('lists a gap in a language that records references and no function of the other one', () => {
    const { code, stdout } = run(() => runCoverageGaps({ json: true }))
    expect(code).toBe(0)
    const listed = (JSON.parse(stdout) as Array<{ name: string }>).map((g) => g.name)
    expect(listed).toContain('gapFnQ7')
    expect(listed).not.toContain('coveredFnQ7')
    expect(listed).not.toContain('luaGapFnQ7')
    expect(listed).not.toContain('luaCallerQ7')
  })

  it('names the language it left out, in json and plain output', () => {
    expect(run(() => runCoverageGaps({ json: true })).stderr).toMatch(/lua.*no references/i)
    expect(run(() => runCoverageGaps({})).stderr).toMatch(/lua.*no references/i)
  })

  it('does not call the project fully tested when only that language is left', () => {
    const only = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-covgaps-lua-only-')))
    try {
      fs.writeFileSync(path.join(only, 'package.json'), '{}')
      cwdSpy.mockReturnValue(only)
      const full = path.join(only, 'only.lua')
      fs.writeFileSync(full, 'function luaOnlyFnQ7() return 1 end\n')
      indexFileSync(full, globalDbPath())
      const r = run(() => runCoverageGaps({ top: 50 }))
      expect(r.stdout).not.toContain('luaOnlyFnQ7')
      expect(r.stdout).toMatch(/lua.*no references/i)
      expect(r.stdout).not.toBe('No coverage gaps found.\n')
    } finally {
      fs.rmSync(only, { recursive: true, force: true })
    }
  })
})
