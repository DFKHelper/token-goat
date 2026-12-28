// Provenance: HAND-DERIVED. Every command string is test data passed to the scanner or the pre_tool_use hook entry as a string and never run. The rows follow the brief's rulings: `command -v` and `-V` only describe a name and run nothing (POSIX `command` utility), a PowerShell call operator takes `/s` as an option, and `rg` with no path reads a piped or redirected stdin (ripgrep behaviour as the brief states it; not re-read from its docs in this run). The hook payloads are inline objects: the Claude Code one uses the field names of https://code.claude.com/docs/en/hooks.md, and the Copilot one is the event after the shim in src/bridges/copilot_cli.ts has renamed its tool to Bash (as in tests/unbounded_walk_context.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { relayInProcess } from '../src/relay.js'
import { invalidateConfigCache } from '../src/config.js'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'
import { scan } from '../src/unbounded_walk_scan.js'

const POSIX: WalkContext = { windows: false, powershell: false }
const GIT_BASH_ON_WINDOWS: WalkContext = { windows: true, powershell: false }
const POWERSHELL: WalkContext = { windows: true, powershell: true }

// The shell sits in the home folder, which is how a hook sees a call whose working directory is home.
const refusedAtHome = (command: string, ctx: WalkContext = POSIX): boolean => detectUnboundedWalk(command, ctx, 0, true) !== null
const refused = (command: string, ctx: WalkContext = POSIX): boolean => detectUnboundedWalk(command, ctx) !== null
const wordsOf = (command: string): string[][] => scan(command, true, false).segments.map((s) => s.words.map((w) => w.text))

describe('a `command -v` lookup runs nothing, so it is not judged as the command it names', () => {
  it.each([
    'command -v find',
    'command -V rg',
    'command -v find /',
    'command -v find ~',
    'command -pv find /',
    'command -v -p du /',
    'command -v rg ~ >/dev/null',
  ])('passes %s', (command) => {
    expect(refusedAtHome(command)).toBe(false)
    expect(refused(command)).toBe(false)
    expect(refusedAtHome(command, GIT_BASH_ON_WINDOWS)).toBe(false)
  })

  it.each([
    'command find',
    'command find /',
    'command -p find /',
    'command -v find; find /',
    'command -v find && rg foo ~',
    'command -v $(find /)',
  ])('still refuses %s', (command) => {
    expect(refusedAtHome(command)).toBe(true)
  })
})

describe('a short slash option after a PowerShell call operator is not a path', () => {
  it.each(['& $tool /s', '& $tool /c', '& $tool /q /s'])('passes %s in PowerShell', (command) => {
    expect(refused(command, POWERSHELL)).toBe(false)
  })

  it.each([
    ['& $tool /', POWERSHELL],
    ['& $tool ~', POWERSHELL],
    ['& $tool C:/', POWERSHELL],
    ['$tool /s', POSIX],
    ['$tool /c', GIT_BASH_ON_WINDOWS],
  ] as const)('still refuses %s', (command, ctx) => {
    expect(refused(command, ctx)).toBe(true)
  })
})

describe('rg with no path reads its piped or redirected input', () => {
  it.each([
    'ls ~ | rg foo',
    'ls | rg foo',
    'cat list.txt | rg -n foo',
    'ls | rg -e foo -e bar',
    'ls | rg -i -F foo',
    'rg foo < list.txt',
    'rg foo <list.txt',
    'rg foo <"list.txt"',
    'rg foo <<< "a b"',
  ])('passes %s from the home folder', (command) => {
    expect(refusedAtHome(command)).toBe(false)
    expect(refusedAtHome(command, POWERSHELL)).toBe(false)
  })

  it.each([
    'rg foo',
    'rg -i foo',
    'rg -e foo',
    'ls ~ | rg --files',
    'ls | rg foo ~',
    'ls | rg foo /',
    'ls | rg --pre cat foo',
    'rg foo | head',
    'echo a && rg foo',
    'echo a | xargs env -C / rg foo',
    'echo a | xargs env -C ~ rg foo',
    'ls | xargs env -C / rg foo',
    'git ls-files | xargs env -C ~ rg foo',
    'git ls-files | xargs -n1 env --chdir=/ rg foo',
    'git ls-files | xargs env -C / rg foo',
    'git ls-files | xargs rg foo',
    'git ls-files | xargs -0 rg foo',
  ])('still refuses %s from the home folder', (command) => {
    expect(refusedAtHome(command)).toBe(true)
  })

  it('still refuses a pattern-only rg after a cd to the home folder, with no pipe', () => {
    expect(refused('cd ~ && rg foo')).toBe(true)
    expect(refused('cd ~ && ls | rg foo')).toBe(false)
  })
})

describe('a redirect glued to a quoted target is a redirect', () => {
  it.each([
    ['echo hi >"out.txt"', [['echo', 'hi']]],
    ['echo hi >>"out.txt"', [['echo', 'hi']]],
    ['echo hi 2>"/dev/null"', [['echo', 'hi']]],
    ["echo hi 2>'/dev/null'", [['echo', 'hi']]],
    ['echo hi &>"out.txt"', [['echo', 'hi']]],
    ['echo hi >&"2"', [['echo', 'hi']]],
    ['cat <"in.txt"', [['cat']]],
    ['echo hi > "out.txt"', [['echo', 'hi']]],
  ])('drops the target of %s', (command, expected) => {
    expect(wordsOf(command)).toEqual(expected)
  })

  it.each([
    ['echo ">"', [['echo', '>']]],
    ['echo "2>"', [['echo', '2>']]],
    ['echo "a>b"', [['echo', 'a>b']]],
    ['echo a">"b', [['echo', 'a>b']]],
    ["echo '<' x", [['echo', '<', 'x']]],
  ])('keeps the quoted word in %s', (command, expected) => {
    expect(wordsOf(command)).toEqual(expected)
  })

  it('does not take a glued redirect target for the path that rg searches', () => {
    expect(refused('cd ~ && rg foo >"out.txt"')).toBe(true)
    expect(refused('cd ~ && rg foo >out.txt')).toBe(true)
    expect(refused('cd ~ && rg foo "src" >"out.txt"')).toBe(false)
  })

  it('reads a here-string glued to its quote as the shell script it feeds', () => {
    expect(refused('bash <<<"find / -name x"')).toBe(true)
    expect(refused('bash <<<"echo hi"')).toBe(false)
  })
})

describe('the pre_tool_use hook entry, Claude Code and Copilot CLI, lookups and piped searches', () => {
  const realPlatform = process.platform
  let project: string
  let seq = 0

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'tg-walk-lookups-'))
    // No clearModuleCaches here: it would empty the hook registry the relay's imports filled once.
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'claudecode')
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '')
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'claude-vscode')
    invalidateConfigCache()
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
    vi.unstubAllEnvs()
    invalidateConfigCache()
    rmSync(project, { recursive: true, force: true })
  })

  const session = (): string => `walk-lookups-${(seq += 1)}-${Math.random().toString(36).slice(2, 10)}`

  function claude(command: string): Record<string, unknown> {
    return { session_id: session(), transcript_path: join(project, 'transcript.jsonl'), cwd: project, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'toolu_walk_lookups' }
  }

  // The shim has already turned Copilot's `bash` and `powershell` into `Bash` when the relay sees the event.
  function copilot(command: string): Record<string, unknown> {
    return { session_id: session(), cwd: project, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }
  }

  const denied = (out: string): boolean => (JSON.parse(out) as { decision?: string }).decision === 'block'

  it.each([['Claude Code', claude], ['Copilot CLI', copilot]] as const)('%s: a piped rg and a `command -v` lookup pass, a bare rg from home is refused', async (_host, payload) => {
    expect(denied(await relayInProcess('pre_tool_use', payload('cd ~ && ls | rg foo')))).toBe(false)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd ~ && command -v find /')))).toBe(false)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd ~ && rg foo >"out.txt"')))).toBe(true)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd ~ && rg foo')))).toBe(true)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd ~ && command find')))).toBe(true)
  })
})
