// The shell a wrapped command runs under off Windows: the host's bash or zsh, so `echo {a,b}` and `time cmd` behave as in the user's own shell, not under dash. Inputs are injected so every row runs on Windows too. Fixtures are HAND-DERIVED from the Debian/Ubuntu layout (/bin/sh is dash, bash lives at /bin/bash or /usr/bin/bash).
import { describe, expect, it } from 'vitest'

import * as bashRunner from '../src/bash_runner.js'
import { wrappedShell } from '../src/shell.js'

const present = (...files: string[]) => (p: string) => files.includes(p)
const linux = (env: NodeJS.ProcessEnv, ...files: string[]): string | boolean =>
  wrappedShell({ platform: 'linux', env, isExe: present(...files) })

describe('wrappedShell off Windows', () => {
  it('uses $SHELL when it is an existing bash', () => {
    expect(linux({ SHELL: '/usr/bin/bash' }, '/usr/bin/bash', '/bin/bash')).toBe('/usr/bin/bash')
  })

  it('uses $SHELL when it is an existing zsh', () => {
    expect(linux({ SHELL: '/usr/bin/zsh' }, '/usr/bin/zsh', '/bin/bash')).toBe('/usr/bin/zsh')
  })

  it('falls to /bin/bash when $SHELL is missing', () => {
    expect(linux({}, '/bin/bash')).toBe('/bin/bash')
  })

  it('falls to /bin/bash when $SHELL names a file that does not exist', () => {
    expect(linux({ SHELL: '/usr/bin/zsh' }, '/bin/bash')).toBe('/bin/bash')
  })

  it('falls through when $SHELL is relative', () => {
    expect(linux({ SHELL: 'bash' }, 'bash', '/bin/bash')).toBe('/bin/bash')
  })

  it('falls through when $SHELL is another shell (fish, dash)', () => {
    expect(linux({ SHELL: '/usr/bin/fish' }, '/usr/bin/fish', '/bin/bash')).toBe('/bin/bash')
    expect(linux({ SHELL: '/bin/dash' }, '/bin/dash', '/bin/bash')).toBe('/bin/bash')
  })

  it('does not take a $SHELL whose name only contains bash', () => {
    expect(linux({ SHELL: '/opt/mybash/rbash-wrapper' }, '/opt/mybash/rbash-wrapper', '/bin/bash')).toBe('/bin/bash')
  })

  it('finds bash on PATH when /bin/bash is absent', () => {
    expect(linux({ PATH: '/nonexistent:/opt/bin:/usr/local/bin' }, '/usr/local/bin/bash')).toBe('/usr/local/bin/bash')
  })

  it('ignores relative PATH entries', () => {
    expect(linux({ PATH: 'bin:.' }, 'bin/bash', './bash')).toBe(true)
  })

  it('uses the POSIX shell (true) when no bash exists', () => {
    expect(linux({ SHELL: '/usr/bin/fish' }, '/usr/bin/fish')).toBe(true)
  })
})

describe('wrappedShell on Windows', () => {
  it('returns the resolved Git Bash and ignores $SHELL', () => {
    const gitBash = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'
    expect(wrappedShell({ platform: 'win32', env: { SHELL: '/usr/bin/zsh' }, isExe: () => true, windowsBash: () => gitBash })).toBe(gitBash)
  })

  it('returns true (cmd.exe) when no bash is found, as before', () => {
    expect(wrappedShell({ platform: 'win32', env: { SHELL: '/usr/bin/bash' }, isExe: () => true, windowsBash: () => null })).toBe(true)
  })
})

describe('a wrapped command under the chosen shell (POSIX only)', () => {
  // Not run on Windows: needs a POSIX host with bash at /bin/bash or on PATH.
  const hasBash = process.platform !== 'win32' && typeof wrappedShell() === 'string'

  it.skipIf(!hasBash)('expands braces as the user shell does, and keeps the exit code', async () => {
    let out = ''
    const ok = await bashRunner.run('echo {a,b}', { filterName: 'generic', writeStdout: (s) => { out += s } })
    expect(ok).toBe(0)
    expect(out).toContain('a b')
    expect(out).not.toContain('{a,b}')
    const failed = await bashRunner.run('exit 7', { filterName: 'generic', writeStdout: () => {} })
    expect(failed).toBe(7)
  })
})
