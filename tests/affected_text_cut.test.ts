// Fixture provenance: HAND-DERIVED. The import graph is written below by hand (core.ts <- mid.ts <- 45 far tests, core.ts <- 5 near tests); hop counts and the expected cut are computed from that layout, not from the matcher.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeAll, describe, expect, it } from 'vitest'

const BUNDLE = join(process.cwd(), 'dist', 'token-goat.mjs')
const NEAR = 5
const FAR = 45

let projectDir: string
let homeDir: string

function run(args: string[]): { out: string; err: string; code: number } {
  const res = spawnSync(process.execPath, [BUNDLE, ...args], {
    cwd: projectDir,
    encoding: 'utf-8',
    env: { ...process.env, TOKEN_GOAT_HOME: homeDir, LOCALAPPDATA: homeDir, XDG_DATA_HOME: homeDir },
  })
  return { out: res.stdout ?? '', err: res.stderr ?? '', code: res.status ?? -1 }
}

const two = (n: number): string => String(n).padStart(2, '0')

/** The far tests sort BEFORE the near ones by name, so a name-order cut would drop the nearest tests and keep the farthest. */
beforeAll(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'tg-affected-cut-'))
  homeDir = mkdtempSync(join(tmpdir(), 'tg-affected-cut-home-'))
  writeFileSync(join(projectDir, 'core.ts'), 'export const core = 1\n')
  writeFileSync(join(projectDir, 'mid.ts'), "import { core } from './core.js'\nexport const mid = core\n")
  for (let i = 0; i < NEAR; i++) writeFileSync(join(projectDir, `z_near_${two(i)}.test.ts`), "import { core } from './core.js'\nexport const n = core\n")
  for (let i = 0; i < FAR; i++) writeFileSync(join(projectDir, `a_far_${two(i)}.test.ts`), "import { mid } from './mid.js'\nexport const f = mid\n")
  const git = (...args: string[]): void => {
    spawnSync('git', args, { cwd: projectDir, encoding: 'utf-8' })
  }
  git('init')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 'T')
  git('add', '-A')
})

describe('affected text form with more than 40 tests', () => {
  it('lists the 40 nearest, fewest import steps first, then says how many it left out', () => {
    const r = run(['affected', 'core.ts'])
    expect(r.code).toBe(0)
    const listed = r.out.split('\n').filter((l) => /^ {2}\S+\.test\.ts$/.test(l)).map((l) => l.trim())
    expect(listed).toHaveLength(40)
    for (let i = 0; i < NEAR; i++) expect(listed, 'a one-step test was cut').toContain(`z_near_${two(i)}.test.ts`)
    expect(listed.slice(0, NEAR), 'the nearest tests do not come first').toEqual(Array.from({ length: NEAR }, (_, i) => `z_near_${two(i)}.test.ts`))
    expect(listed.slice(NEAR)).toEqual(Array.from({ length: 40 - NEAR }, (_, i) => `a_far_${two(i)}.test.ts`))
    expect(r.out).toContain('10 more test files not listed')
    expect(r.out).toContain('--quiet or --json')
    expect(r.out).toContain(`all ${NEAR + FAR}`)
  })

  it('keeps --quiet and --json complete', () => {
    const q = run(['affected', 'core.ts', '--quiet'])
    expect(q.out.split('\n').filter((l) => l !== '')).toHaveLength(NEAR + FAR)
    expect(q.out).not.toContain('not listed')
    const j = run(['affected', 'core.ts', '--json'])
    const parsed = JSON.parse(j.out) as { testFiles: string[] }
    expect(parsed.testFiles).toHaveLength(NEAR + FAR)
    expect(Object.keys(parsed).sort()).toEqual(['depth', 'depthLimited', 'reachedCount', 'testFiles', 'unexploredAtFrontier', 'unknownSeeds'])
  })

  it('prints exactly 40 and 5 tests as before, with no cut line', () => {
    const forty = run(['affected', 'core.ts', '--filter', '^(z_near|a_far_[0-2]|a_far_3[0-4])'])
    expect(forty.out).toContain('40 affected test files')
    expect(forty.out).not.toContain('not listed')
    const five = run(['affected', 'core.ts', '--filter', '^z_near'])
    expect(five.out).toContain('5 affected test files')
    expect(five.out).not.toContain('not listed')
  })
})
