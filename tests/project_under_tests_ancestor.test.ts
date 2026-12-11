// HAND-DERIVED: layout, git index and every expected answer are written here, not read off a classifier.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { computeAffected } from '../src/affected.js'
import { runCallers, runImpact } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { captureStdout } from './helpers/capture-stdout.js'

describe('a project whose root sits under a tests/ ancestor', () => {
  it('keeps production files out of the test set when the command runs from a subdirectory', () => {
    const base = mkdtempSync(join(tmpdir(), 'tg-tests-ancestor-'))
    const root = join(base, 'tests', 'proj')
    const src = join(root, 'src')
    try {
      mkdirSync(src, { recursive: true })
      mkdirSync(join(root, 'lib'), { recursive: true })
      writeFileSync(join(root, 'package.json'), '{ "name": "proj" }\n')
      const def = join(src, 'def.ts')
      const prod = join(src, 'prod-caller.ts')
      const prodTest = join(src, 'prod-caller.test.ts')
      const sibling = join(root, 'lib', 'x.ts')
      writeFileSync(def, 'export function ancestorTargetFn() { return 1 }\n')
      writeFileSync(prod, "import { ancestorTargetFn } from './def.js'\nexport function ancestorProdCaller() { return ancestorTargetFn() }\n")
      writeFileSync(prodTest, "import { ancestorProdCaller } from './prod-caller.js'\nexport const t = ancestorProdCaller\n")
      writeFileSync(sibling, "import { ancestorTargetFn } from '../src/def.js'\nexport const s = ancestorTargetFn\n")
      // affected lists git-tracked files, so the fixture must be a git repo with its files added.
      const git = (...args: string[]): void => {
        execFileSync('git', args, { cwd: root, stdio: 'ignore' })
      }
      git('init', '-q')
      git('config', 'gc.auto', '0')
      git('config', 'maintenance.auto', 'false')
      git('add', '-A')
      for (const f of [def, prod, prodTest]) indexFileSync(normalizePath(f))

      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(src)
      try {
        // affected.ts:96: a production source is not a test because an ancestor directory is named tests.
        const affected = computeAffected({ files: [prod], cwd: src })
        expect(affected.testFiles, 'a non-test source was classified as an affected test').toEqual(['prod-caller.test.ts'])
        // lib/ is outside the cwd subtree git lists, so the sibling is an unknown seed, never a test.
        const outside = computeAffected({ files: [sibling], cwd: src })
        expect(outside.testFiles, 'a sibling-directory file reached testFiles').toEqual([])
        expect(outside.unknownSeeds, 'the sibling-directory file was not reported as an unknown seed').toEqual([sibling])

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
      rmSync(base, { recursive: true, force: true })
    }
  })
})
