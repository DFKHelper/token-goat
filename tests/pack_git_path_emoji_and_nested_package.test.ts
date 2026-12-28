// unquoteGitPath keeps a character outside the BMP whole, and pack --stdin finds root-relative names from a subfolder that has its own package.json.
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { unquoteGitPath } from '../src/pack.js'
import { BUNDLE } from './helpers/bundle.js'
import { gitInitInto } from './helpers/git-repo.js'
import { indexableDir } from './helpers/temp-config.js'

const NOISE = ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'user.email=t@t.t', '-c', 'user.name=t']
const git = (cwd: string, args: string[]): string => execFileSync('git', [...NOISE, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

// HAND-DERIVED: git quotes a name holding a quote or tab and, with core.quotePath off, leaves an emoji as itself (U+1F600 is the pair D83D DE00 in UTF-16).
describe('unquoteGitPath with an emoji kept as itself', () => {
  it('returns the emoji whole beside an escaped quote and an escaped tab', () => {
    expect(unquoteGitPath('dir/\\"\u{1F600}\\".ts')).toBe('dir/"\u{1F600}".ts')
    expect(unquoteGitPath('a\\t\u{1F600}b')).toBe('a\t\u{1F600}b')
  })

  it('still decodes octal bytes next to an emoji', () => {
    expect(unquoteGitPath('caf\\303\\251-\u{1F600}')).toBe('caf\u00e9-\u{1F600}')
  })
})

describe('pack --stdin from a subfolder with its own package.json', () => {
  it('finds a name git printed from the repository root', () => {
    const root = indexableDir()
    gitInitInto(root)
    fs.mkdirSync(path.join(root, 'sub'))
    fs.mkdirSync(path.join(root, 'lib'))
    fs.writeFileSync(path.join(root, 'sub', 'package.json'), '{"name":"inner"}\n')
    fs.writeFileSync(path.join(root, 'lib', 'plain.ts'), 'export const plainMarker = 1\n')
    git(root, ['add', '.'])
    git(root, ['commit', '-q', '-m', 'init'])
    fs.writeFileSync(path.join(root, 'lib', 'plain.ts'), 'export const plainMarker = 2\n')
    const sub = path.join(root, 'sub')
    const names = git(sub, ['diff', '--name-only'])
    expect(names.trim()).toBe('lib/plain.ts')
    const res = spawnSync(process.execPath, [BUNDLE, 'pack', '--format', 'text'], { cwd: sub, encoding: 'utf8', timeout: 30000, input: names })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('plainMarker = 2')
  })

  it('refuses a file outside the repository', () => {
    const root = indexableDir()
    gitInitInto(root)
    fs.mkdirSync(path.join(root, 'sub'))
    fs.writeFileSync(path.join(root, 'sub', 'package.json'), '{"name":"inner"}\n')
    const other = indexableDir()
    fs.writeFileSync(path.join(other, 'secret.ts'), 'export const outsideMarker = 1\n')
    const res = spawnSync(process.execPath, [BUNDLE, 'pack', '--format', 'text'], { cwd: path.join(root, 'sub'), encoding: 'utf8', timeout: 30000, input: path.join(other, 'secret.ts') + '\n' })
    expect(res.stdout).not.toContain('outsideMarker')
  })
})
