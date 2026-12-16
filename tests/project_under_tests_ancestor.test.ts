// HAND-DERIVED: layout, git index and every expected answer are written here, not read off a classifier.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { computeAffected } from '../src/affected.js'
import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { runCallers, runImpact } from '../src/graph_commands.js'
import { removeFileFromIndex } from '../src/index_prune.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { captureStdout } from './helpers/capture-stdout.js'

// A git fixture: gc and maintenance are off, or temp-dir removal races maintenance.lock.
function gitInit(root: string): void {
  for (const args of [['init', '-q'], ['config', 'gc.auto', '0'], ['config', 'maintenance.auto', 'false'], ['add', '-A']]) {
    execFileSync('git', args, { cwd: root, stdio: 'ignore' })
  }
}

describe('a project whose root sits under a tests/ ancestor', () => {
  it('keeps production files out of the test set when the command runs from a subdirectory', () => {
    const base = mkdtempSync(join(tmpdir(), 'tg-tests-ancestor-'))
    const root = join(base, 'tests', 'proj')
    const src = join(root, 'src')
    const def = join(src, 'def.ts')
    const prod = join(src, 'prod-caller.ts')
    const prodTest = join(src, 'prod-caller.test.ts')
    try {
      mkdirSync(src, { recursive: true })
      mkdirSync(join(root, 'lib'), { recursive: true })
      writeFileSync(join(root, 'package.json'), '{ "name": "proj" }\n')
      const sibling = join(root, 'lib', 'x.ts')
      writeFileSync(def, 'export function ancestorTargetFn() { return 1 }\n')
      writeFileSync(prod, "import { ancestorTargetFn } from './def.js'\nexport function ancestorProdCaller() { return ancestorTargetFn() }\n")
      writeFileSync(prodTest, "import { ancestorProdCaller } from './prod-caller.js'\nexport const t = ancestorProdCaller\n")
      writeFileSync(sibling, "import { ancestorTargetFn } from '../src/def.js'\nexport const s = ancestorTargetFn\n")
      gitInit(root)
      for (const f of [def, prod, prodTest]) indexFileSync(normalizePath(f))

      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(src)
      try {
        // Paths are project-relative, so the tests/ ancestor above the root never makes a source a test.
        const affected = computeAffected({ files: [prod], cwd: src })
        expect(affected.testFiles, 'a non-test source was classified as an affected test').toEqual(['src/prod-caller.test.ts'])
        // lib/ sits inside the project root, so git lists it: the seed is tracked, and nothing imports it.
        const outside = computeAffected({ files: [sibling], cwd: src })
        expect(outside.testFiles, 'a sibling-directory file reached testFiles').toEqual([])
        expect(outside.unknownSeeds, 'a tracked project file was reported as an unknown seed').toEqual([])

        // graph_commands.ts:113 (runCallers), :438 (runImpact): a production caller survives --exclude-tests.
        let callersCode = -1
        const callers = captureStdout(() => {
          callersCode = runCallers({ symbol: 'ancestorTargetFn', excludeTests: true })
        })
        expect(callersCode, 'runCallers --exclude-tests exited non-zero: the production caller was suppressed').toBe(0)
        expect(callers, 'runCallers --exclude-tests dropped the production caller').toContain('ancestorProdCaller')
        let impactCode = -1
        const impact = captureStdout(() => {
          impactCode = runImpact({ symbol: 'ancestorTargetFn', excludeTests: true })
        })
        expect(impactCode, 'runImpact --exclude-tests exited non-zero: the production caller was suppressed').toBe(0)
        expect(impact, 'runImpact --exclude-tests dropped the production caller').toContain('ancestorProdCaller')
      } finally {
        cwdSpy.mockRestore()
      }
    } finally {
      for (const f of [def, prod, prodTest]) removeFileFromIndex(getDb(globalDbPath()), normalizePath(f))
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('lists a tests/ importer of a changed source when the command runs from src/', () => {
    const base = mkdtempSync(join(tmpdir(), 'tg-tests-ancestor-'))
    const root = join(base, 'tests', 'proj')
    const src = join(root, 'src')
    try {
      mkdirSync(src, { recursive: true })
      mkdirSync(join(root, 'tests'), { recursive: true })
      writeFileSync(join(root, 'package.json'), '{ "name": "proj" }\n')
      const def = join(src, 'def.ts')
      writeFileSync(def, 'export const importerTargetValue = 1\n')
      writeFileSync(join(root, 'tests', 'foo.test.ts'), "import { importerTargetValue } from '../src/def.js'\nexport const t = importerTargetValue\n")
      gitInit(root)
      // The importer lies outside the cwd subtree, so the graph must be built from the project root.
      const affected = computeAffected({ files: [def], cwd: src })
      expect(affected.testFiles, 'a tests/ importer of the changed file was not listed').toEqual(['tests/foo.test.ts'])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('tests --filter against the project-root-relative path, so an anchored ^tests/ pattern selects the tests', () => {
    const base = mkdtempSync(join(tmpdir(), 'tg-tests-ancestor-'))
    const root = join(base, 'tests', 'proj')
    const src = join(root, 'src')
    try {
      mkdirSync(src, { recursive: true })
      mkdirSync(join(root, 'tests'), { recursive: true })
      writeFileSync(join(root, 'package.json'), '{ "name": "proj" }\n')
      const def = join(src, 'def.ts')
      writeFileSync(def, 'export const filterTargetValue = 1\n')
      writeFileSync(join(root, 'tests', 'foo.test.ts'), "import { filterTargetValue } from '../src/def.js'\nexport const t = filterTargetValue\n")
      writeFileSync(join(src, 'bar.test.ts'), "import { filterTargetValue } from './def.js'\nexport const u = filterTargetValue\n")
      gitInit(root)
      // The output prints root-relative paths, so --filter is matched against that same spelling, not the absolute path.
      const affected = computeAffected({ files: [def], cwd: src, filter: '^tests/' })
      expect(affected.testFiles, '--filter ^tests/ matched nothing: the pattern was tested against the absolute path').toEqual(['tests/foo.test.ts'])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('a --filter of ^src/ selects the root-relative source file, not its tests/ importer', () => {
    const base = mkdtempSync(join(tmpdir(), 'tg-tests-ancestor-'))
    const root = join(base, 'tests', 'proj')
    const src = join(root, 'src')
    try {
      mkdirSync(src, { recursive: true })
      mkdirSync(join(root, 'tests'), { recursive: true })
      writeFileSync(join(root, 'package.json'), '{ "name": "proj" }\n')
      const def = join(src, 'def.ts')
      writeFileSync(def, 'export const filterTargetValue = 1\n')
      writeFileSync(join(root, 'tests', 'foo.test.ts'), "import { filterTargetValue } from '../src/def.js'\nexport const t = filterTargetValue\n")
      gitInit(root)
      // The seed is reached at hop 0; the importer is one hop out and does not start with src/.
      const affected = computeAffected({ files: [def], cwd: src, filter: '^src/' })
      expect(affected.testFiles, '--filter ^src/ did not select exactly the root-relative source file').toEqual(['src/def.ts'])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
