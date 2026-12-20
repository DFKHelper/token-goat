/** Guard: every tracked .ts under tests/, scripts/, evals/ is loaded by tsconfig.tests.json (typecheck:tests). */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { ROOT } from '../helpers/bundle.js'
import { trackedFiles } from '../helpers/tracked-files.js'

const TYPECHECKED_ROOTS = ['tests/', 'scripts/', 'evals/']

interface TypecheckProject {
  include: string[]
  exclude: string[]
}

// Read from the tsconfig's JSON, the source tsc itself reads, so the guard cannot drift from it.
function testTypecheckProject(): TypecheckProject {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'tsconfig.tests.json'), 'utf8')) as Partial<TypecheckProject>
  return { include: config.include ?? [], exclude: config.exclude ?? [] }
}

function trackedSourceFiles(): string[] {
  return trackedFiles({ pathspec: ['*.ts'] }).filter((f) => TYPECHECKED_ROOTS.some((root) => f.startsWith(root)))
}

// Minimal glob match: `**` spans segments, `*` stays in one; a name with no `*` also covers files beneath it.
function matchesGlob(pattern: string, filePath: string): boolean {
  if (!pattern.includes('*')) {
    const dir = pattern.replace(/\/+$/, '')
    return filePath === dir || filePath.startsWith(`${dir}/`)
  }
  const rx = pattern
    .split('/')
    .map((seg) => (seg === '**' ? '(?:[^/]+/)*' : `${seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}/`))
    .join('')
    .replace(/\/$/, '')
  return new RegExp(`^${rx}$`).test(filePath)
}

function isLoaded(filePath: string, project: TypecheckProject): boolean {
  return project.include.some((p) => matchesGlob(p, filePath)) && !project.exclude.some((p) => matchesGlob(p, filePath))
}

describe('the test typecheck project loads every tracked TypeScript file it should', () => {
  const project = testTypecheckProject()

  it('names the roots it checks, so the parse below is not vacuous', () => {
    expect(project.include).toEqual(expect.arrayContaining(['tests/**/*', 'scripts/**/*.ts', 'evals/**/*.ts']))
  })

  it('loads every tracked file under tests/, scripts/ and evals/', () => {
    const files = trackedSourceFiles()
    // Calibration: an empty git ls-files would pass every check below without looking at anything.
    expect(files.length).toBeGreaterThan(500)

    // A file listed here is tracked and never typechecked: add its directory to `include` in tsconfig.tests.json.
    const unloaded = files.filter((f) => !isLoaded(f, project))
    expect(unloaded).toEqual([])
  })

  it('does not load a file outside those roots', () => {
    // Negative control: the matcher must reject files the project does not name, or the check above proves nothing.
    for (const stray of ['scratch/draft.ts', 'src/inline.ts']) {
      expect(isLoaded(stray, project)).toBe(false)
    }
  })

  it('does not load a file under an excluded directory, and keeps a longer sibling name', () => {
    // Negative control: an excluded directory covers the files under it, and not a longer sibling name.
    const excluding: TypecheckProject = { include: ['tests/**/*'], exclude: ['tests/fixtures'] }
    expect(isLoaded('tests/fixtures/x.ts', excluding)).toBe(false)
    expect(isLoaded('tests/fixtures_extra/x.ts', excluding)).toBe(true)
  })
})
