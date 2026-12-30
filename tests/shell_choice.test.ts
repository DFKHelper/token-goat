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

// PROVENANCE: FORMAT-DERIVED. The installed Copilot CLI 1.0.129 (prebuilds/win32-x64/runtime.node) names COPILOT_BASH_PATH, /bin/bash, /usr/bin/bash, /usr/local/bin/bash and a NixOS bash path as its shell candidates and reads no $SHELL there; its shell tool is described as "a persistent Bash session" (cli-main.js).
describe('wrappedShell for a host that always runs bash', () => {
  const copilot = (env: NodeJS.ProcessEnv, ...files: string[]): string | boolean =>
    wrappedShell({ platform: 'linux', env, isExe: present(...files), host: 'copilot_cli' })

  it('Copilot CLI with SHELL=/bin/zsh runs bash', () => {
    expect(copilot({ SHELL: '/bin/zsh' }, '/bin/zsh', '/bin/bash')).toBe('/bin/bash')
  })
  it('Copilot CLI prefers the bash it was told with COPILOT_BASH_PATH', () => {
    expect(copilot({ SHELL: '/bin/zsh', COPILOT_BASH_PATH: '/opt/b/bash' }, '/bin/zsh', '/bin/bash', '/opt/b/bash')).toBe('/opt/b/bash')
  })
  it('Copilot CLI ignores a COPILOT_BASH_PATH that is not there', () => {
    expect(copilot({ COPILOT_BASH_PATH: '/opt/b/bash' }, '/bin/bash')).toBe('/bin/bash')
  })
  it('Claude Code with SHELL=/bin/zsh stays zsh', () => {
    expect(wrappedShell({ platform: 'linux', env: { SHELL: '/bin/zsh' }, isExe: present('/bin/zsh', '/bin/bash'), host: 'claudecode' })).toBe('/bin/zsh')
  })
  it('a host nobody confirmed (hermes) keeps $SHELL', () => {
    expect(wrappedShell({ platform: 'linux', env: { SHELL: '/bin/zsh' }, isExe: present('/bin/zsh', '/bin/bash'), host: 'hermes' })).toBe('/bin/zsh')
  })
  it('Windows is unchanged for Copilot CLI', () => {
    expect(wrappedShell({ platform: 'win32', host: 'copilot_cli', windowsBash: () => 'C:/Git/bin/bash.exe' })).toBe('C:/Git/bin/bash.exe')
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
