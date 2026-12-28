/** `git ls-files` quotes a name holding a non-ASCII byte, a quote or a tab unless asked for NUL separation, so the tracked listing lost those files. */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { gitInitInto } from './helpers/git-repo.js'
import { indexableDir } from './helpers/temp-config.js'
import { listTrackedFiles, listTrackedFilesAsync } from '../src/repomap.js'

const ACCENTED = 'caf\u00e9.ts'
// A quote and a tab cannot be in a Windows file name; there the accented name carries the case.
const AWKWARD = process.platform === 'win32' ? [] : ['say "hi".ts', 'tab\there.ts']
const NAMES = ['plain.ts', ACCENTED, ...AWKWARD]

function trackedRepo(): string {
  const root = indexableDir()
  gitInitInto(root)
  for (const name of NAMES) fs.writeFileSync(path.join(root, name), 'export {}\n')
  const noise = ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false']
  execFileSync('git', [...noise, 'add', '.'], { cwd: root, stdio: 'ignore' })
  return root
}

// HAND-DERIVED: the file names are the ones written above; the expected listing is those names joined onto the folder.
describe('listTrackedFiles with names git would quote', () => {
  it('lists every tracked name, the sync and async readers alike', async () => {
    const root = trackedRepo()
    const want = NAMES.map((n) => path.join(root, n)).sort()
    expect(listTrackedFiles(root).files.sort()).toEqual(want)
    expect([...(await listTrackedFilesAsync(root)).files].sort()).toEqual(want)
  })

  it('lists a single tracked file whose name git would quote', () => {
    const root = trackedRepo()
    expect(listTrackedFiles(path.join(root, ACCENTED)).files).toEqual([path.join(root, ACCENTED)])
  })

  it('lists untracked names too when asked', () => {
    const root = trackedRepo()
    fs.writeFileSync(path.join(root, 'na\u00efve.ts'), 'export {}\n')
    expect(listTrackedFiles(root, undefined, { includeUntracked: true }).files).toContain(path.join(root, 'na\u00efve.ts'))
  })
})
