// Provenance: HAND-DERIVED. Each command is a shell line whose meaning follows from bash quoting (a backslash escapes a double quote inside double quotes), GNU xargs (no command word runs echo) and rg or grep taking a path argument; the harmless lines are the ones the walk guard refused in review finding 4.
import { describe, expect, it } from 'vitest'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'

const POSIX: WalkContext = { windows: false, powershell: false }
const GIT_BASH_ON_WINDOWS: WalkContext = { windows: true, powershell: false }
const POWERSHELL: WalkContext = { windows: true, powershell: true }

function refused(command: string, ctx: WalkContext): boolean {
  return detectUnboundedWalk(command, ctx) !== null
}

describe('the walk guard lets a harmless search past', () => {
  it.each([
    'rg foo src/m/home',
    'rg foo src/m/Users',
    'rg foo lib/c/home',
    'grep -rn foo web/a/Users',
    String.raw`grep -nE "x=\"(a|b$)" f.ts`,
    String.raw`grep -n "a\"b" f.ts`,
    'git branch --show-current | xargs',
    'echo a b | xargs',
  ])('passes %s', (command) => {
    expect(detectUnboundedWalk(command, POSIX)).toBeNull()
    expect(detectUnboundedWalk(command, GIT_BASH_ON_WINDOWS)).toBeNull()
  })
})

describe('the walk guard still refuses a walk from a root', () => {
  it.each([
    'find / -name x',
    'find /home -name x',
    'rg foo /home',
    'rg foo /Users',
    'find ~ -name x',
    'find $HOME -name x',
    'find C:/ -name x',
    'find /c -name x',
    'find /mnt/c -name x',
    'echo / | xargs find -name x',
    'echo /home | xargs rg foo',
    String.raw`echo "a\"b" ; find / -name x`,
    String.raw`echo "a\"b" && rg foo /home`,
    String.raw`echo "a\"b" ; echo / | xargs find -name x`,
    'echo $(find / -name x)',
    String.raw`echo "$(find / -name x)"`,
    'rg foo /m/home',
  ])('refuses %s', (command) => {
    expect(refused(command, POSIX)).toBe(true)
    expect(refused(command, GIT_BASH_ON_WINDOWS)).toBe(true)
  })

  it('reads a backslash as a plain character in PowerShell, so a quote after it still closes the string', () => {
    expect(refused('rg foo "C:\\x\\" ; find / -name y', POWERSHELL)).toBe(true)
  })
})
