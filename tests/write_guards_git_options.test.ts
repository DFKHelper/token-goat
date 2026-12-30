import { describe, expect, it } from 'vitest'

import { findShellSafetyViolation, shellScanWork } from '../src/write_guards.js'

const RESET = 'destructive-git-reset'
const CLEAN = 'destructive-git-clean'

describe('a hard reset is refused wherever its options stand', () => {
  // Provenance: FORMAT-DERIVED from `git reset -h` (git 2.x on this host): usage `git reset [--mixed|--soft|--hard|--merge|--keep] [-q] [<commit>]`; options stand in any order, the revision may come first, and global options (`-C <path>`, `-c <name>=<value>`, `--git-dir=<path>`, `-P | --no-pager`) come from `git -h`.
  it.each([
    'git reset --hard',
    'git reset HEAD~1 --hard',
    'git reset -q HEAD~1 --hard',
    'git reset --hard HEAD~1',
    'git reset --quiet --hard',
    'git -C repo reset --hard',
    'git -c core.pager=cat reset --hard',
    'git --git-dir=.git reset --hard',
    'git --git-dir .git reset HEAD --hard',
    'git --no-pager reset -q --hard',
    'git -P -C "my repo" reset origin/main --hard',
    'git.exe -C repo reset HEAD --hard',
    'GIT -C repo RESET --HARD',
    'git reset -U3 --hard',
    'git reset --unified 3 --hard',
    'git reset --ha',
    'git reset "--hard"',
    'sudo git reset HEAD --hard',
    'bash -c "git reset HEAD --hard"',
    'git status && git -C repo reset origin/main --hard',
    'git reset --pathspec-from-file list.txt --hard',
  ])('refuses %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe(RESET)
  })

  // Provenance: HAND-DERIVED: a soft or mixed reset keeps the working tree; a word after a lone `--` is a path; a branch whose name contains "hard" is a revision, not an option.
  it.each([
    'git reset --soft HEAD~1',
    'git reset HEAD~1',
    'git reset --mixed',
    'git reset -- --hard',
    'git reset HEAD -- --hard',
    'git reset feature-hard-fix',
    'git reset origin/hard',
    'git -C hard reset --soft HEAD~1',
    'git -c hard=1 reset --soft HEAD~1',
    'git status --hard',
    'git log --hard',
    'git reset --soft HEAD~1; git status --hard',
    'git reset -q && git commit -m "reset --hard later"',
  ])('allows %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).not.toBe(RESET)
  })
})

describe('a forced clean of untracked and ignored files is refused wherever its letters stand', () => {
  // Provenance: FORMAT-DERIVED from `git clean -h` (git 2.x on this host): `[-d] [-f] [-i] [-n] [-q] [-e <pattern>] [-x | -X] [--] [<pathspec>...]`; `-f`, `-d` and `-x` are separate options that combine.
  it.each([
    'git clean -fdx',
    'git clean -f -d -x',
    'git clean -fd -x',
    'git clean -xf -d',
    'git clean --force -d -x',
    'git clean --force -dx',
    'git -C repo clean -fdx',
    'git --no-pager clean -f -d -x',
    'git clean -fdx -e keep.txt',
    'git clean -e keep.txt -f -d -x',
    'git clean -f -d -x -- src',
    'sudo git clean -f -d -x',
    'git clean -nfdx && git clean -fdx',
    'git clean -n -f -d -x; git -C repo clean -f -d -x',
  ])('refuses %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe(CLEAN)
  })

  // Provenance: FORMAT-DERIVED from `git clean -h`: `-n` / `--dry-run` shows what would be removed and deletes nothing. HAND-DERIVED for the rest: without all of f, d and x the clean keeps what the old rule kept.
  it.each([
    'git clean -nfdx',
    'git clean -n -f -d -x',
    'git clean -fdxn',
    'git clean -f -d -x -n',
    'git clean --dry-run -fdx',
    'git clean -fdx --dry-run',
    'git clean --dry-run -f -d -x',
    'git -C repo clean -n -fdx',
    'git clean -nfd',
    'git clean -fd',
    'git clean -f',
    'git clean -- -fdx',
    'git clean -f -d -- -x',
    'git status -fdx',
  ])('allows %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).not.toBe(CLEAN)
  })
})

describe('scanning git options does work in proportion to the line', () => {
  const work = (command: string): number => shellScanWork(command)

  it.each([
    ['repeated git words', (n: number) => 'git '.repeat(n) + 'status'],
    ['repeated global options', (n: number) => 'git ' + '--no-pager '.repeat(n) + 'status'],
    ['repeated reset options', (n: number) => 'git reset ' + '-q '.repeat(n) + '--soft'],
    ['repeated clean options', (n: number) => 'git clean ' + '-n '.repeat(n) + '-fdx'],
    ['repeated reset commands', (n: number) => 'git reset --soft; '.repeat(n)],
  ])('%s', (_name, build) => {
    const small = work(build(200))
    expect(work(build(400))).toBeLessThanOrEqual(2 * small + 10)
  })
})
