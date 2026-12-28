/** What suggestPaths (src/path_suggest.ts) offers for a missing file that lies in another project than the current one: that project's own files, as full paths, never a same-named file of the current project spelled relative to it. Every expectation is HAND-DERIVED from the tree built below: the asked file is one edit from a file that exists beside it in project `other`, and from a different file of the same name in the current project `home`. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { suggestPaths } from '../src/path_suggest.js'

let base: string
let home: string
let other: string
let bare: string

function put(root: string, rel: string, body = 'export const marker = 1\n'): string {
  const file = join(root, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, body, 'utf8')
  return file
}

const slash = (p: string): string => p.replace(/\\/g, '/')

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-ps-foreign-')))
  home = join(base, 'home')
  other = join(base, 'other')
  bare = join(base, 'bare')
  put(home, 'package.json', '{"name":"home"}\n')
  indexFileSync(normalizePath(put(home, 'src/write_guard_hooks.ts')))
  put(other, 'package.json', '{"name":"other"}\n')
  put(other, 'src/write_guard_hooks.ts')
  put(other, 'src/credentials.ts')
  put(bare, 'src/write_guard_hooks.ts')
})

afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('a missing file of another project', () => {
  it('offers the file beside it, as a full path, and not the same name in the current project', () => {
    expect(suggestPaths(join(other, 'src', 'write_guards_hooks.ts'), home, home)).toEqual([slash(join(other, 'src', 'write_guard_hooks.ts'))])
  })

  it('still names the current project file relative to the working directory (the control)', () => {
    expect(suggestPaths('src/write_guards_hooks.ts', home, home)).toEqual(['src/write_guard_hooks.ts'])
  })

  it('names a current project file by its full path when the asked file lies in a folder that is no project', () => {
    // The index spells the drive letter in lower case, so the comparison folds case.
    const [shown] = suggestPaths(join(bare, 'src', 'write_guards_hooks.ts'), home, home)
    expect(shown?.toLowerCase()).toBe(slash(join(home, 'src', 'write_guard_hooks.ts')).toLowerCase())
  })

  it('still leaves out a credential file name of the other project', () => {
    expect(suggestPaths(join(other, 'src', 'credential.ts'), home, home)).toEqual([])
  })
})
