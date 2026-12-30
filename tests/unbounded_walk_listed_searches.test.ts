// Provenance: HAND-DERIVED from GNU grep option parsing (-L lists files without a match, -a reads binary as text, -m N stops after N matches, -r and -R recurse, -f reads patterns from a file, -- ends the options) and POSIX sh word rules (a variable set once before its use holds that value; for, read, eval, a subshell and a second assignment change or hide it); the Copilot CLI payload shape (toolName, toolArgs as a JSON string) is FORMAT-DERIVED from tests/fixtures/harness_hook_payloads.ts. The strings are data and are never run.
import { describe, expect, it } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import { walkRefusal } from '../src/hooks_bash.js'
import { relayInProcess } from '../src/relay.js'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'
import { makeHookEvent } from './helpers/hook-event.js'

const POSIX: WalkContext = { windows: false, powershell: false }
const GIT_BASH_ON_WINDOWS: WalkContext = { windows: true, powershell: false }
const TICK = String.fromCharCode(96)

function form(command: string, ctx: WalkContext): string | null {
  return detectUnboundedWalk(command, ctx)?.form ?? null
}

const SEARCH_ALLOWED = [
  "cat rootlist | xargs grep 'a|b'",
  "cat rootlist | xargs grep 'foo.*bar'",
  "cat rootlist | xargs grep 'a:b'",
  'cat rootlist | xargs grep "say hi"',
  "cat rootlist | xargs grep -e 'a|b'",
  'cat rootlist | xargs grep -L foo',
  'cat rootlist | xargs grep -a foo',
  'cat rootlist | xargs grep -m 1 foo',
  'cat rootlist | xargs grep -m1 foo',
  "cat rootlist | xargs grep -n -m 3 'a|b'",
  'cat rootlist | xargs grep -- foo',
  'echo package.json | xargs grep -ho version',
  'git ls-files | xargs grep -L foo',
  "git ls-files | xargs grep -a -m 2 'a|b'",
]

const SEARCH_REFUSED = [
  'cat rootlist | xargs grep -r foo',
  'cat rootlist | xargs grep -R foo',
  'cat rootlist | xargs grep -rL foo',
  'cat rootlist | xargs grep -f pats',
  'cat rootlist | xargs grep -nf pats',
  "cat rootlist | xargs grep '$x'",
  'cat rootlist | xargs grep foo bar',
  'cat rootlist | xargs grep -e a b',
  'cat rootlist | xargs grep -e a -e b',
  'cat rootlist | xargs grep -m foo',
  'cat rootlist | xargs grep -m',
  'cat rootlist | xargs grep -m x y',
  'cat rootlist | xargs grep -- foo bar',
  'cat rootlist | xargs grep -d recurse foo',
  'cat rootlist | xargs grep --recursive foo',
  'cat rootlist | xargs grep -a -r foo',
  'cat rootlist | xargs grep ' + TICK + 'x' + TICK,
]

const VARIABLE_ALLOWED = [
  "V='npx vitest run tests/a.test.ts'; timeout 80 $V",
  'V="npx vitest run a"; timeout 80 "$V"',
  "V='npx vitest run a'; timeout 80 ${V}",
  "A=1; V='npx vitest run a'; timeout 80 $V",
  "V='npx vitest run a'; echo hi; timeout 80 $V",
  "V='npx vitest run a' && timeout 80 $V",
  "set -- npx vitest run a; timeout 80 \"$@\"",
]

const VARIABLE_REFUSED = [
  'F=find; $F /',
  'F=find; timeout 80 $F /',
  "V='find /'; $V",
  "V='npx vitest run a'; V=find; timeout 80 $V",
  "V=npx; for V in find; do timeout 80 $V /; done",
  'V=npx; read V; timeout 80 $V',
  'V=npx; source other.sh; timeout 80 $V',
  'V=npx; eval "V=find"; timeout 80 $V',
  "V='npx $X'; timeout 80 $V",
  'V=' + TICK + 'echo find' + TICK + '; timeout 80 $V',
  '(V=npx); timeout 80 $V',
  'f() { true; V=npx; }; f; timeout 80 $V',
  "echo hi; V='npx vitest run a'; timeout 80 $V",
  'timeout 80 $V',
  'V=npx; unset V; timeout 80 $V',
  'V=npx; export V=find; timeout 80 $V',
  'set -- find /; timeout 80 "$@"',
  'set -- npx; shift; timeout 80 "$@"',
  "V='npx vitest'; $V | xargs $V",
]

describe('a search over a listed set is judged on its pattern and flags', () => {
  it.each(SEARCH_ALLOWED)('allows %s', (command) => {
    expect(form(command, POSIX)).toBeNull()
    expect(form(command, GIT_BASH_ON_WINDOWS)).toBeNull()
  })

  it.each(SEARCH_REFUSED)('refuses %s', (command) => {
    expect(form(command, POSIX)).toBe('xargs')
    expect(form(command, GIT_BASH_ON_WINDOWS)).toBe('xargs')
  })
})

describe('a command word that is a variable is judged by its one literal value', () => {
  it.each(VARIABLE_ALLOWED)('allows %s', (command) => {
    expect(form(command, POSIX)).toBeNull()
    expect(form(command, GIT_BASH_ON_WINDOWS)).toBeNull()
  })

  it.each(VARIABLE_REFUSED)('refuses %s', (command) => {
    expect(form(command, POSIX)).not.toBeNull()
    expect(form(command, GIT_BASH_ON_WINDOWS)).not.toBeNull()
  })
})

async function copilotDenies(command: string): Promise<boolean> {
  const input = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command }), cwd: process.cwd() })
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, wait) => relayInProcess(event, payload, wait) })
  return result.stdout.includes('deny')
}

async function claudeDenies(command: string): Promise<boolean> {
  return (await walkRefusal(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command } }))) !== null
}

describe('the hook entry on both hosts', () => {
  it('Claude Code allows a listed search and a one-valued variable, and refuses a root walk through a variable', async () => {
    expect(await claudeDenies("cat rootlist | xargs grep 'a|b'")).toBe(false)
    expect(await claudeDenies("V='npx vitest run a'; timeout 80 $V")).toBe(false)
    expect(await claudeDenies('cat rootlist | xargs grep -r foo')).toBe(true)
    expect(await claudeDenies('F=find; $F /')).toBe(true)
  })

  it('Copilot CLI allows a listed search and a one-valued variable, and refuses a root walk through a variable', async () => {
    expect(await copilotDenies("cat rootlist | xargs grep 'a|b'")).toBe(false)
    expect(await copilotDenies("V='npx vitest run a'; timeout 80 $V")).toBe(false)
    expect(await copilotDenies('cat rootlist | xargs grep -r foo')).toBe(true)
    expect(await copilotDenies('F=find; $F /')).toBe(true)
  })
})
