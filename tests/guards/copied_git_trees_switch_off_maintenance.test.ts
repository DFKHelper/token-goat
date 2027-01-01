/** Guard against a test that commits in a scratch repository and then copies a tree with cpSync without switching `maintenance.auto` off. A commit can start git's own maintenance in the background; it prunes and repacks files while cpSync walks the tree, so the copy fails at random (ENOENT on a vanished loose object or lock file, seen on macOS). tests/helpers/git-repo.ts passes `-c maintenance.auto=false` on every call, and a test with its own git helper must do the same; a test that imports the helper is covered by it. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TESTS_DIR = path.join(HERE, '..')
const SELF = path.basename(fileURLToPath(import.meta.url))

const SWITCH_OFF = 'maintenance.auto=false'
const HELPER_IMPORT = /from\s+['"]\.{1,2}\/(?:helpers\/)?git-repo(?:\.js)?['"]/

/** Does the source commit (a quoted `commit` among git's arguments) and copy a tree with cpSync? Whole-line comments are ignored. */
export function commitsAndCopies(source: string): boolean {
  const code = source.split('\n').filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*')).join('\n')
  return /['"]commit['"]/.test(code) && /\bcpSync\(/.test(code)
}

/** Does the source switch git maintenance off, itself or through the shared helper? */
export function switchesMaintenanceOff(source: string): boolean {
  return source.includes(SWITCH_OFF) || HELPER_IMPORT.test(source)
}

function testFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'fixtures') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) testFiles(full, out)
    else if (entry.name.endsWith('.ts') && entry.name !== SELF) out.push(full)
  }
  return out
}

describe('a test that copies a committed scratch repository switches git maintenance off', () => {
  const candidates = testFiles(TESTS_DIR).filter((file) => commitsAndCopies(fs.readFileSync(file, 'utf8')))
  const rel = (file: string): string => path.relative(TESTS_DIR, file).split(path.sep).join('/')

  it('finds the files known to commit and copy, so it cannot pass by finding nothing', () => {
    pinnedPopulation({
      what: 'test files that commit in a scratch repository and copy a tree with cpSync',
      items: candidates.map(rel),
      floor: 3,
      mustInclude: ['helpers/prepush_hook_rows.ts', 'prepush_focus.test.ts', 'prepush_green.test.ts'],
    })
  })

  it('has no such file that leaves maintenance on', () => {
    const offenders = candidates.filter((file) => !switchesMaintenanceOff(fs.readFileSync(file, 'utf8'))).map(rel)
    expect(offenders).toEqual([])
  })

  it('judges a file by what it commits, copies and sets', () => {
    // HAND-DERIVED: one line of each shape, written from the rule above, not from the scan.
    const both = "git('commit', '-q')\ncpSync(a, b)\n"
    expect(commitsAndCopies(both)).toBe(true)
    expect(commitsAndCopies("git('commit', '-q')\n")).toBe(false)
    expect(commitsAndCopies('cpSync(a, b)\n')).toBe(false)
    expect(commitsAndCopies("// git('commit')\n// cpSync(a, b)\n")).toBe(false)
    expect(switchesMaintenanceOff(`${both}'-c', '${SWITCH_OFF}'\n`)).toBe(true)
    expect(switchesMaintenanceOff("import { git } from './helpers/git-repo.js'\n")).toBe(true)
    expect(switchesMaintenanceOff(both)).toBe(false)
  })
})
