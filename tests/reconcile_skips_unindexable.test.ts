/** A sweep must add no file that `token-goat index` skips (no known language and not an embeddable document), and must still add one it would index. Provenance: HAND-DERIVED. The file names are the kinds the brief lists; each verdict follows from `detectLanguageOfFile` returning 'unknown' for them and `isEmbeddableDocument` being false, which the first row reads off the same shared predicate the `index` command calls. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

import { reconcileProjectWith } from '../src/reconcile.js'
import { resolveIndexPath } from '../src/paths.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { indexableDir } from './helpers/temp-config.js'

const SKIPPED: readonly string[] = ['yarn.lock', 'go.sum', 'logo.svg', 'a.test.snap', 'data.csv']

describe('reconcile sweep leaves out what `index` skips', () => {
  it.each(SKIPPED)('does not add %s, and adds a source file beside it', (name) => {
    const dir = gitRepoWithCommit()
    fs.writeFileSync(path.join(dir, name), 'a b c\n')
    fs.writeFileSync(path.join(dir, 'keep.ts'), 'export const keep = 1\n')
    const dbPath = path.join(indexableDir(), 'global.db')
    const listing = { files: [resolveIndexPath(name, dir), resolveIndexPath('keep.ts', dir)], timedOut: false }

    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, listing)

    expect(result.added).toContain(resolveIndexPath('keep.ts', dir))
    expect(result.added).not.toContain(resolveIndexPath(name, dir))
  })
})
