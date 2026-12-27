import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { computeBashFingerprints, isBashEntryStale, normalizeCommandForCacheKey, type BashOutputEntry } from '../src/bash_output_cache.js'
import { normalizePath } from '../src/paths.js'
import { bashRecallKey, stripOutputPipeline } from '../src/hooks_bash_commands.js'

// HAND-DERIVED: shell spellings of one file computed from the POSIX and Git Bash path rules, not from the extractor under test.
function entryFor(command: string, cwd: string): BashOutputEntry {
  return { id: 'x', command, output: 'old text\n', exitCode: 0, storedAt: Date.now(), sizeBytes: 9, fingerprints: computeBashFingerprints(command, cwd) }
}

describe('a cat of a shell-spelled path is never served as current once the file changes', () => {
  let home = ''
  let saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-recall-home-'))
    saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
    process.env['HOME'] = home
    process.env['USERPROFILE'] = home
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(home, { recursive: true, force: true })
  })

  const rewrites = (command: string, file: string): void => {
    fs.writeFileSync(file, 'one\n')
    const entry = entryFor(command, home)
    expect(isBashEntryStale(entry, command, home)).toBe(false)
    fs.writeFileSync(file, 'two, longer\n')
    expect(isBashEntryStale(entry, command, home)).toBe(true)
  }

  it('watches the file a tilde names', () => rewrites('cat ~/x.ts', path.join(home, 'x.ts')))
  it('watches the file $HOME names', () => rewrites('cat $HOME/x.py', path.join(home, 'x.py')))
  it('watches the file ${HOME} names', () => rewrites('cat ${HOME}/x.py', path.join(home, 'x.py')))

  it.runIf(process.platform === 'win32')('watches the file a Git Bash drive spelling names', () => {
    const slashed = normalizePath(home)
    const spelled = `/${slashed.slice(0, 1)}${slashed.slice(2)}/x.ts`
    rewrites(`cat ${spelled}`, path.join(home, 'x.ts'))
  })

  it.each(['cat $FOO/x.ts', 'cat ~bob/x.ts', 'cat $(pwd)/x.ts', 'cat `pwd`/x.ts', 'cat *.ts', 'cat ~/missing.ts'])('counts an unresolvable operand as stale: %s', (command) => {
    fs.writeFileSync(path.join(home, 'x.ts'), 'one\n')
    expect(isBashEntryStale(entryFor(command, home), command, home)).toBe(true)
  })

  it('still serves a plain relative cat while the file is unchanged', () => {
    fs.writeFileSync(path.join(home, 'plain.ts'), 'one\n')
    const entry = entryFor('cat plain.ts', home)
    expect(isBashEntryStale(entry, 'cat plain.ts', home)).toBe(false)
    fs.writeFileSync(path.join(home, 'plain.ts'), 'changed\n')
    expect(isBashEntryStale(entry, 'cat plain.ts', home)).toBe(true)
  })
})

describe('the backslash fold belongs to the commands PowerShell or cmd ran', () => {
  it('keeps two POSIX commands that differ in a backslash apart', () => {
    expect(normalizeCommandForCacheKey('pytest tests\\a.py')).not.toBe(normalizeCommandForCacheKey('pytest tests/a.py'))
    expect(normalizeCommandForCacheKey('pytest tests\\a.py', 'posix')).not.toBe(normalizeCommandForCacheKey('pytest tests/a.py', 'posix'))
  })
  it('folds for PowerShell and cmd', () => {
    expect(normalizeCommandForCacheKey('pytest tests\\a.py', 'ps')).toBe(normalizeCommandForCacheKey('pytest tests/a.py', 'ps'))
    expect(normalizeCommandForCacheKey('dir C:\\foo\\bar', 'cmd')).toBe('dir C:/foo/bar')
  })
})

describe('the recall key of a command whose output goes to a file', () => {
  it('differs from the plain command', () => {
    expect(bashRecallKey('npm test > out.txt', '/p')).not.toBe(bashRecallKey('npm test', '/p'))
    expect(bashRecallKey('npm test >> out.txt', '/p')).not.toBe(bashRecallKey('npm test', '/p'))
    expect(bashRecallKey('npm test &> out.txt', '/p')).not.toBe(bashRecallKey('npm test', '/p'))
  })
  it('still shares a key with the stream merge and the output pipeline', () => {
    expect(bashRecallKey('npm test 2>&1', '/p')).toBe(bashRecallKey('npm test', '/p'))
    expect(bashRecallKey('npm test 2>/dev/null', '/p')).toBe(bashRecallKey('npm test', '/p'))
    expect(bashRecallKey('npm test | tail -5', '/p')).toBe(bashRecallKey('npm test', '/p'))
  })
})

describe('firstTopLevelPipe through stripOutputPipeline', () => {
  it('reads a backslash inside single quotes as a plain character', () => {
    expect(stripOutputPipeline("echo 'a\\' | head -1")).toBe("echo 'a\\'")
  })
  it('does not cut inside a command substitution', () => {
    expect(stripOutputPipeline('echo $(ls | head -3)')).toBe('echo $(ls | head -3)')
    expect(stripOutputPipeline('echo `ls | wc -l`')).toBe('echo `ls | wc -l`')
    expect(stripOutputPipeline('echo $(ls | wc -l) | tail -1')).toBe('echo $(ls | wc -l)')
  })
  it('still cuts a real pipe and keeps a quoted one', () => {
    expect(stripOutputPipeline('npm test | tail')).toBe('npm test')
    expect(stripOutputPipeline('grep "a|b" f | head')).toBe('grep "a|b" f')
  })
})

describe('several operands and detailed listings', () => {
  let dir = ''
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-recall-ops-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('a cat of two files goes stale when the second changes', () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'a\n')
    fs.writeFileSync(path.join(dir, 'b.ts'), 'b\n')
    const entry = entryFor('cat a.ts b.ts', dir)
    expect(isBashEntryStale(entry, 'cat a.ts b.ts', dir)).toBe(false)
    fs.writeFileSync(path.join(dir, 'b.ts'), 'bb\n')
    expect(isBashEntryStale(entry, 'cat a.ts b.ts', dir)).toBe(true)
  })

  it('a cat of two files with one unresolvable operand is stale', () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'a\n')
    expect(isBashEntryStale(entryFor('cat a.ts $X/b.ts', dir), 'cat a.ts $X/b.ts', dir)).toBe(true)
  })

  it('a cat piped onward watches only its own operands', () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'a\n')
    const entry = entryFor('cat a.ts | head -3', dir)
    expect(isBashEntryStale(entry, 'cat a.ts | head -3', dir)).toBe(false)
  })

  it('an ls of two folders goes stale when the second gains an entry', () => {
    fs.mkdirSync(path.join(dir, 'p'))
    fs.mkdirSync(path.join(dir, 'q'))
    const entry = entryFor('ls p q', dir)
    expect(isBashEntryStale(entry, 'ls p q', dir)).toBe(false)
    fs.writeFileSync(path.join(dir, 'q', 'new.txt'), 'n\n')
    expect(isBashEntryStale(entry, 'ls p q', dir)).toBe(true)
  })

  it('an ls -l goes stale when an entry changes size without a name change', () => {
    fs.writeFileSync(path.join(dir, 'f.txt'), 'one\n')
    const entry = entryFor('ls -l', dir)
    expect(isBashEntryStale(entry, 'ls -l', dir)).toBe(false)
    fs.writeFileSync(path.join(dir, 'f.txt'), 'one two three\n')
    expect(isBashEntryStale(entry, 'ls -l', dir)).toBe(true)
  })

  it('a plain ls ignores a content change that leaves the names alone', () => {
    fs.writeFileSync(path.join(dir, 'f.txt'), 'one\n')
    const entry = entryFor('ls', dir)
    fs.writeFileSync(path.join(dir, 'f.txt'), 'one two three\n')
    expect(isBashEntryStale(entry, 'ls', dir)).toBe(false)
  })
})
