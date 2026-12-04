// Walk-guard bypasses that main 453548d0cd allowed and the pre-split commits 5fffc7910, 94506acf0 and e1b0fd7e2 refused. A row's provenance: HAND-DERIVED from the <sha> test vectors, confirmed allowed on main 453548d0cd (row numbers in the group names; `git show <sha>` in this repository lists the vectors). The near-miss rows (bounded or project-local) are HAND-DERIVED from the same vectors and must stay allowed. The audit groups at the end (S1-2 to S1-5) are HAND-DERIVED from the tools' own syntax: find(1) start paths and globs, cmd.exe `dir /s` switch runs, PowerShell `-Parameter:value` colon form (about_Parameters); no row is read off the matcher. Not ported: the unreadable-start rows 11, 12, 14, 15, 16, 17 and 18 (a `$x` or `%x%` start, a parenthesised PowerShell start); main never had that class and it is a policy choice, see the commit message.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'
import { expandWord } from '../src/unbounded_walk_words.js'
import { walkRefusal } from '../src/hooks_bash.js'
import { makeHookEvent } from './helpers/hook-event.js'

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

describe('audit S1-2: a glob segment directly under a root or home is a root start', () => {
  refused([
    ['find /*/ -name x', 'find', ALL],
    ['find /[!.]* -name x', 'find', ALL],
    ['find /*/lib -name x', 'find', ALL],
    ['find ~/*/ -name x', 'find', ALL],
    ['find /c/*/ -name x', 'find', WINDOWS],
    ['find C:/*/ -name x', 'find', WINDOWS],
  ])
  allowed([
    ['find ./*/ -maxdepth 1 -name x', ALL],
    ['find /*/ -maxdepth 2 -name x', ALL],
    ['find /usr/*/ -name x', ALL],
    ['find src/*/ -name x', ALL],
    ['find ~/src/*/ -name x', ALL],
    ['find C:/src/*/ -name x', WINDOWS],
    ['find //?/UNC/host/share/dir -name x', WINDOWS],
  ])
})

describe('audit S1-3: a depth past the ceiling of 3 does not bound a root walk', () => {
  refused([
    ['find / -maxdepth 999999 -name x', 'find', ALL],
    ['find / -maxdepth 4 -name x', 'find', ALL],
    ['find ~ -maxdepth 999999999999999999999999 -name x', 'find', ALL],
    ['tree -L 999999 /', 'tree', ALL],
    ['fd -d 999999 x /', 'fd', ALL],
    ['rg --max-depth 999999 x /', 'rg', ALL],
    ['Get-ChildItem -Path C:/ -Recurse -Depth 999999', 'gci', [POWERSHELL]],
  ])
  allowed([
    ['find / -maxdepth 2 -name x', ALL],
    ['find / -maxdepth 3 -name x', ALL],
    ['find / -maxdepth 0002 -name x', ALL],
    ['find . -maxdepth 2', ALL],
    ['find src -maxdepth 999999 -name x', ALL],
    ['tree -L 2 /', ALL],
    ['fd -d 3 x /', ALL],
    ['rg --max-depth 3 x /', ALL],
    ['Get-ChildItem -Path C:/ -Recurse -Depth 3', [POWERSHELL]],
    ['Get-ChildItem -Path src -Recurse -Depth 999999', [POWERSHELL]],
  ])
})

describe('audit S1-4: cmd dir switches glued with no space still recurse', () => {
  refused([
    ['cmd /c dir /s/b C:/', 'dir', WINDOWS],
    ['cmd /c dir /b/s C:/', 'dir', WINDOWS],
    ['cmd /c dir /a:d/s C:/', 'dir', WINDOWS],
    ['cmd /c dir /S/B C:@BS@', 'dir', [POWERSHELL]],
    ['dir /s/b C:/', 'dir', WINDOWS],
    ['findstr /s/i x C:/', 'findstr', WINDOWS],
  ])
  allowed([
    ['cmd /c dir /s/b src', WINDOWS],
    ['cmd /c dir /b C:/', WINDOWS],
    ['cmd /c dir /a:d/b C:/', WINDOWS],
    ['dir /s/b src', WINDOWS],
    ['findstr /s/i x src', WINDOWS],
    ['findstr /i x C:/', WINDOWS],
  ])
})

describe('audit S1-5: a PowerShell -Parameter:value path is the named path', () => {
  refused([
    ['Get-ChildItem -Path:C:/ -Recurse', 'gci', [POWERSHELL]],
    ['Get-ChildItem -Path:C:@BS@ -Recurse', 'gci', [POWERSHELL]],
    ['Get-ChildItem -LiteralPath:C:/ -Recurse', 'gci', [POWERSHELL]],
    ['gci -Pa:C:/ -r', 'gci', [POWERSHELL]],
    ['gci -Path:~ -Recurse', 'gci', [POWERSHELL]],
    ['Set-Location -Path:C:/; gci -r', 'gci', [POWERSHELL]],
  ])
  allowed([
    ['Get-ChildItem -Path:src -Recurse', [POWERSHELL]],
    ['Get-ChildItem -Path:C:/src -Recurse', [POWERSHELL]],
    ['Get-ChildItem -Path:C:/ -Recurse -Depth 2', [POWERSHELL]],
    ['Get-ChildItem -Path:C:/ -Recurse -Depth:2', [POWERSHELL]],
    ['gci -Filter:*.ts -r src', [POWERSHELL]],
    ['Set-Location -Path:src; gci -r', [POWERSHELL]],
  ])
})

describe('review F4: a brace list is expanded under its 64-word cap, never past it', () => {
  // HAND-DERIVED: n adjacent `{a,b}` groups stand for 2^n words in a shell (bash brace expansion), so 6 groups are 64 and 7 are 128.
  const groups = (n: number): string => '{a,b}'.repeat(n)
  afterEach(() => vi.restoreAllMocks())

  it('reads a 30-group list as a root without building 2^30 words', () => {
    expect(expandWord({ text: groups(30), quoted: false })).toEqual(['/'])
  })
  it('runs the brace pattern fewer than 5000 times for 18 groups (2^18 words if the cap came last)', () => {
    const exec = vi.spyOn(RegExp.prototype, 'exec')
    expandWord({ text: groups(18), quoted: false })
    expect(exec.mock.calls.length).toBeLessThan(5000)
  })
  it('keeps 6 groups whole and reads 7 as a root', () => {
    expect(expandWord({ text: groups(6), quoted: false })).toHaveLength(64)
    expect(expandWord({ text: groups(7), quoted: false })).toEqual(['/'])
  })
  refused([[`find ${groups(30)} -name x`, 'find', ALL]])
  allowed([
    [`find ${groups(6)} -name x`, ALL],
    ['find {a,b}/{c,d} -name x', ALL],
  ])
})

describe('item 8: wrappers that run another command, and the vectors that already held', () => {
  // HAND-DERIVED from each tool's own syntax: watch(1) `[-n sec] command`, taskset(1) `[-c list | mask] command`, flock(1) `[-w sec] file command` or `file -c script`, su(1) and runuser(1) `-c script`.
  refused([
    ['watch find / -name x', 'find', ALL],
    ['watch -n 5 find / -name x', 'find', ALL],
    ['taskset -c 0 find / -name x', 'find', ALL],
    ['taskset 0x1 find / -name x', 'find', ALL],
    ['flock /tmp/l find / -name x', 'find', ALL],
    ['flock -w 5 /tmp/l find / -name x', 'find', ALL],
    ["flock /tmp/l -c 'find / -name x'", 'find', ALL],
    ['su -c "find / -name x"', 'find', ALL],
    ["su user -c 'find /'", 'find', ALL],
    ["runuser -l user -c 'find /'", 'find', ALL],
    ['find {/,/tmp} -name x', 'find', ALL],
    ['find {{/,/a},/b} -name x', 'find', ALL],
    ['find C:@BS@ -name x', 'find', ALL],
  ])
  allowed([
    ['watch find src -name x', ALL],
    ['watch -n 5 df', ALL],
    ['taskset -c 0 find src -name x', ALL],
    ['taskset -c 0 find / -maxdepth 2 -name x', ALL],
    ['flock /tmp/l find src -name x', ALL],
    ["flock /tmp/l -c 'find src -name x'", ALL],
    ['su -c "find src -name x"', ALL],
    ['su -c "echo hi"', ALL],
    ['find /home/user -name x', ALL],
  ])
})

describe('flock and watch: the --wait and --command spellings, and a quoted watch command', () => {
  // HAND-DERIVED from flock(1) `--wait`/`--command` and watch(1) `[-n sec] command` syntax, not the matcher.
  refused([
    ['flock --wait 5 /tmp/l find / -name x', 'find', ALL],
    ["flock /tmp/l --command 'find / -name x'", 'find', ALL],
    ["flock -w 5 /tmp/l --command 'find / -name x'", 'find', ALL],
    ["watch 'find / -name x'", 'find', ALL],
    ["watch -n 5 'find / -name x'", 'find', ALL],
  ])
  allowed([
    ['flock --wait 5 /tmp/l find src -name x', ALL],
    ["flock /tmp/l --command 'find src -name x'", ALL],
    ['flock -w 5 /tmp/l find . -maxdepth 2', ALL],
    ["watch 'ls'", ALL],
    ["watch 'find src -name x'", ALL],
  ])
})

describe('review F6: input that used to overflow the stack is judged, not thrown', () => {
  // HAND-DERIVED: 5000 repeats of one word, far past any command a person writes; each recursed once per repeat (a stack overflow in node's default 984 kB stack).
  const deep = { brace: `find ${'{a,b}'.repeat(5000)} -name x`, xargs: `${'xargs '.repeat(5000)}find /` }
  const event = (command: string) =>
    makeHookEvent({ toolName: 'Bash', toolInput: { command }, sessionId: 'f6-synthetic', raw: { cwd: 'proj' } })

  it('does not throw on 5000 brace lists', () => {
    expect(() => detectUnboundedWalk(deep.brace, POSIX)).not.toThrow()
  })
  it('does not throw on 5000 chained xargs words', () => {
    expect(() => detectUnboundedWalk(deep.xargs, POSIX)).not.toThrow()
  })
  it('denies the 5000-list find through the hook instead of letting a throw read as allowed', async () => {
    expect((await walkRefusal(event(deep.brace)))?.hookType).toBe('deny')
  })
  it('denies the 5000-word xargs chain through the hook', async () => {
    expect((await walkRefusal(event(deep.xargs)))?.hookType).toBe('deny')
  })
  it('lets a bounded find through the hook', async () => {
    expect(await walkRefusal(event('find src -name x'))).toBeNull()
  })
  it('refuses the deep inputs by form in every context', () => {
    for (const ctx of ALL) {
      expect(form(deep.brace, ctx), where(ctx)).toBe('find')
      expect(form(deep.xargs, ctx), where(ctx)).toBe('nesting')
    }
  })
  refused([
    ['find src -name x | xargs -n1 xargs -n1 xargs -n1 xargs -n1 find /', 'nesting', ALL],
  ])
  allowed([
    ['find src -name x | xargs grep foo', ALL],
    ['find src -name x | xargs -n1 grep foo', ALL],
  ])
})
