// Walk-guard bypasses that main 453548d0cd allowed and the pre-split commits 5fffc7910, 94506acf0 and e1b0fd7e2 refused.
// A row's provenance: HAND-DERIVED from the <sha> test vectors, confirmed allowed on main 453548d0cd by C:/tgwt/sm_out/unsure/verify.md (row numbers in the group names).
// The near-miss rows (bounded or project-local) are HAND-DERIVED from the same vectors and must stay allowed.
// Not ported: the unreadable-start rows 11, 12, 14, 15, 16, 17 and 18 (a `$x` or `%x%` start, a parenthesised PowerShell start); main never had that class and it is a policy choice, see the commit message.
import { describe, expect, it } from 'vitest'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'

const POSIX: WalkContext = { windows: false, powershell: false }
const WINDOWS_BASH: WalkContext = { windows: true, powershell: false }
const POWERSHELL: WalkContext = { windows: true, powershell: true }
const BS = String.fromCharCode(92)

type Contexts = readonly WalkContext[]
const ALL: Contexts = [POSIX, WINDOWS_BASH, POWERSHELL]
const WINDOWS: Contexts = [WINDOWS_BASH, POWERSHELL]

const form = (command: string, ctx: WalkContext): string | null =>
  detectUnboundedWalk(command.replaceAll('@BS@', BS), ctx)?.form ?? null
const where = (ctx: WalkContext): string => (ctx.powershell ? 'powershell' : ctx.windows ? 'git-bash-windows' : 'posix')

/** One test per row and context: the command is refused with `expected` as its form. */
function refused(rows: readonly (readonly [command: string, expected: string, contexts: Contexts])[]): void {
  it('registers at least one refusal row', () => expect(rows.length).toBeGreaterThan(0))
  for (const [command, expected, contexts] of rows) {
    for (const ctx of contexts) {
      it(`refuses ${command} as ${expected} (${where(ctx)})`, () => {
        expect(form(command, ctx), `${command} in ${where(ctx)}`).toBe(expected)
      })
    }
  }
}

/** One test per row and context: nothing refuses the command. */
function allowed(rows: readonly (readonly [command: string, contexts: Contexts])[]): void {
  it('registers at least one allowed row', () => expect(rows.length).toBeGreaterThan(0))
  for (const [command, contexts] of rows) {
    for (const ctx of contexts) {
      it(`keeps ${command} allowed (${where(ctx)})`, () => {
        expect(form(command, ctx), `${command} in ${where(ctx)}`).toBeNull()
      })
    }
  }
}

describe('5fffc7910: cmd /c in every spelling reads its script (verify rows 1-10)', () => {
  refused([
    ['cmd //c "dir /s /b C:/"', 'dir', [WINDOWS_BASH]],
    ['cmd.exe //c "dir /s /b C:/"', 'dir', [WINDOWS_BASH]],
    ['cmd //C "dir /s C:/"', 'dir', [WINDOWS_BASH]],
    ['cmd //c "cd /d C:/ && dir /s"', 'dir', [WINDOWS_BASH]],
    ['cmd //k "dir /s C:/"', 'dir', [WINDOWS_BASH]],
    ['cmd //s //c "dir /s C:/"', 'dir', [WINDOWS_BASH]],
    ['cmd /r "dir /s C:@BS@"', 'dir', [POWERSHELL]],
    ['cmd /cdir /s C:@BS@', 'dir', [POWERSHELL]],
    ['cmd /d/c "dir /s C:@BS@"', 'dir', [POWERSHELL]],
    ['cmd /e:on/c "dir /s C:@BS@"', 'dir', [POWERSHELL]],
  ])
  allowed([
    ['cmd //c "dir /b"', [WINDOWS_BASH]],
    ['cmd //c "dir /s src"', [WINDOWS_BASH]],
    ['cmd //c "cd /d src && dir /s"', [WINDOWS_BASH]],
    ['cmd /r "dir /s src"', [POWERSHELL]],
    ['cmd /d/c "dir /s src"', [POWERSHELL]],
    ['cmd /c/s "dir /s C:/"', [WINDOWS_BASH]],
  ])
})

describe('5fffc7910: where /r after a cd to a root (verify row 13)', () => {
  refused([['cd /d C:@BS@ && where /r . x', 'recurse', WINDOWS]])
  allowed([
    ['where /r . x', WINDOWS],
    ['where /r src x', WINDOWS],
    ['cd src && where /r . x', WINDOWS],
    ['cd /d src && where /r . x', WINDOWS],
  ])
})

describe('e1b0fd7e2: a find start behind -- or a brace list is still the start (verify rows 30-35)', () => {
  refused([
    ['find -- /', 'find', ALL],
    ['find -- / -name x', 'find', ALL],
    ['find /{,tmp}', 'find', ALL],
    ['find {/,src}', 'find', ALL],
    ['find {src,/}', 'find', ALL],
    ['find {a,{b,/}}', 'find', ALL],
  ])
  allowed([
    ['find -- src', ALL],
    ['find -- / -maxdepth 1', ALL],
    ['find -f src', ALL],
    ['find {src,tests} -name x', ALL],
    ['find /{tmp,var}', ALL],
    ['find {1..3}', ALL],
    ['find "{/,src}"', [POSIX, WINDOWS_BASH]],
  ])
})

describe('94506acf0: sh -c -- reads the script after the end-of-options marker (verify rows 24-25)', () => {
  refused([
    ["sh -c -- 'find / -name x'", 'find', ALL],
    ["bash -c -- 'find /'", 'find', ALL],
  ])
  allowed([
    ["sh -c -- 'find src -name x'", ALL],
    ["bash -c -- 'echo hi'", ALL],
    ["bash -c -x 'find src'", ALL],
  ])
})

describe('94506acf0: PowerShell iex and function bodies run their script (verify rows 26-29)', () => {
  refused([
    ["iex 'Get-ChildItem C:/ -Recurse'", 'gci', [POWERSHELL]],
    ["Invoke-Expression 'Get-ChildItem C:/ -Recurse'", 'gci', [POWERSHELL]],
    ["iex 'cd C:/; gci -r'", 'gci', [POWERSHELL]],
    ['function f { Get-ChildItem C:/ -Recurse }; f', 'gci', [POWERSHELL]],
  ])
  allowed([
    ["iex 'gci -r src'", [POWERSHELL]],
    ["Invoke-Expression 'Get-ChildItem src -Recurse'", [POWERSHELL]],
    ['iex $x', [POWERSHELL]],
    ['function f { Get-ChildItem src -Recurse }; f', [POWERSHELL]],
  ])
})

describe('94506acf0: UNC share roots and FileSystem:: provider paths (verify rows 19-23)', () => {
  refused([
    ['gci -r @BS@@BS@server@BS@share@BS@*', 'gci', [POWERSHELL]],
    ['gci -r FileSystem::C:@BS@', 'gci', [POWERSHELL]],
    ['gci -r Microsoft.PowerShell.Core@BS@FileSystem::C:@BS@', 'gci', [POWERSHELL]],
    ['gci -r FileSystem::@BS@@BS@server@BS@share', 'gci', [POWERSHELL]],
    ['cd FileSystem::C:@BS@; gci -r', 'gci', [POWERSHELL]],
  ])
  allowed([
    ['gci -r @BS@@BS@server@BS@share@BS@src', [POWERSHELL]],
    ['gci -r FileSystem::C:@BS@src', [POWERSHELL]],
    ['gci -r FileSystem::C:@BS@ -Depth 2', [POWERSHELL]],
    ['cd FileSystem::C:@BS@src; gci -r', [POWERSHELL]],
  ])
})
