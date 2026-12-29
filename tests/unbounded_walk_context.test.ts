// Provenance: every command string is HAND-DERIVED test data, passed as a string to the scanner and never run. The refused rows follow the rule's own definition (a recursive tool started at a root or home folder, found by the shell's own grammar: https://www.gnu.org/software/bash/manual/html_node/Shell-Expansions.html for command, arithmetic and process substitution, https://www.gnu.org/software/bash/manual/html_node/Arrays.html for arrays, and https://www.gnu.org/software/bash/manual/html_node/Double-Quotes.html for the backslash inside double quotes). The row `tail -n +$((1+1)) "$F"` is the shape of a refusal seen in this project's transcripts. The hook payload envelopes are HAND-DERIVED inline objects: the Claude Code one uses the field names of https://code.claude.com/docs/en/hooks.md, and the Copilot one is the event after the shim in src/bridges/copilot_cli.ts has renamed its tool to Bash.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { relayInProcess } from '../src/relay.js'
import { invalidateConfigCache } from '../src/config.js'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'
import { scan } from '../src/unbounded_walk_scan.js'

const POSIX: WalkContext = { windows: false, powershell: false }

function form(command: string, ctx: WalkContext = POSIX): string | null {
  return detectUnboundedWalk(command, ctx)?.form ?? null
}

const wordsOf = (command: string): string[][] => scan(command, true, false).segments.map((s) => s.words.map((w) => w.text))

describe('scan -- the words around a substitution or an array stay one command', () => {
  it.each([
    ['command substitution', 'du -sh $(true) /', [['du', '-sh', '$', '/'], ['true']]],
    ['process substitution', 'du -sh <(true) /', [['du', '-sh', '$', '/'], ['true']]],
    ['arithmetic substitution', 'tail -n +$((1+1)) file', [['tail', '-n', '+$', 'file'], ['1+1']]],
    ['array', 'A=(x y) z', [['A=', 'z'], ['x', 'y']]],
    ['two deep', 'du $(echo $(true) q) /', [['du', '$', '/'], ['echo', '$', 'q'], ['true']]],
  ])('%s', (_kind, command, expected) => {
    expect(wordsOf(command)).toEqual(expected)
  })

  it('keeps the substituted mark that the xargs check reads on the outer command only', () => {
    const { segments } = scan('xargs $(true) rm', true, false)
    expect(segments.map((s) => s.substituted)).toEqual([true, false])
  })

  it('reads an unclosed bracket the way it always did: the outer words end at the bracket', () => {
    expect(wordsOf('du -sh $(true')).toEqual([['du', '-sh', '$'], ['true']])
    expect(wordsOf('du -sh $((1+1')).toEqual([['du', '-sh', '$'], ['1+1']])
  })

  it('keeps a pipe in front of the outer command when a substitution sits inside it', () => {
    const { segments } = scan('ls | xargs $(true) rm', true, false)
    expect(segments.map((s) => s.pipedIn)).toEqual([false, true, false])
  })
})

describe('detectUnboundedWalk -- bug 1, a substitution does not split the command around it', () => {
  it('refuses a root disk usage that has an empty substitution before the path', () => {
    expect(form('du -sh $(true) /')).toBe('du')
    expect(form('du -sh <(true) /')).toBe('du')
    expect(form('du -sh $((1+1)) /')).toBe('du')
    expect(form('du $(echo $(true)) /')).toBe('du')
  })

  it('lets a tail of a quoted variable through when its line count is arithmetic', () => {
    expect(form('F=package.json; tail -n +$((1+1)) "$F"')).toBeNull()
  })

  it('still refuses a root search inside a live substitution', () => {
    expect(form('echo $(find / -name x)')).toBe('find')
    expect(form('echo $(echo $(find / -name x))')).toBe('find')
    expect(form('x=$((1+1)); find / -name x')).toBe('find')
    expect(form('echo "$(find / -name x)"')).toBe('find')
  })

  it('still refuses an xargs command word that holds a substitution', () => {
    expect(form('ls | xargs $(true) rm')).toBe('xargs')
  })
})

describe('detectUnboundedWalk -- bug 2, an escaped substitution inside double quotes is text', () => {
  it('lets an escaped dollar bracket and an escaped backtick through', () => {
    expect(form('echo "run \\$(\\$x.Id) first"')).toBeNull()
    expect(form('echo "run \\`find /\\` first"')).toBeNull()
  })

  it('still refuses an unescaped one, also after an escaped one and after an escaped backslash', () => {
    expect(form('echo "\\$(true) $(find / -name x)"')).toBe('find')
    expect(form('echo "\\\\$(find / -name x)"')).toBe('find')
    expect(form('echo "`find / -name x`"')).toBe('find')
  })

  it('still reads the text of an escaped substitution that goes into another shell', () => {
    expect(form('bash -c "echo \\$(find / -name x)"')).toBe('find')
    expect(form('eval "echo \\$(find / -name x)"')).toBe('find')
  })
})

describe('the pre_tool_use hook entry, Claude Code and Copilot CLI, substitution rows', () => {
  const realPlatform = process.platform
  let project: string
  let seq = 0

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'tg-walk-context-'))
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

  const session = (): string => `walk-context-${(seq += 1)}-${Math.random().toString(36).slice(2, 10)}`

  function claude(command: string): Record<string, unknown> {
    return { session_id: session(), transcript_path: join(project, 'transcript.jsonl'), cwd: project, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'toolu_walk_context' }
  }

  // The shim has already turned Copilot's `bash` and `powershell` into `Bash` when the relay sees the event.
  function copilot(command: string): Record<string, unknown> {
    return { session_id: session(), cwd: project, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }
  }

  const denied = (out: string): boolean => (JSON.parse(out) as { decision?: string }).decision === 'block'

  it.each([['Claude Code', claude], ['Copilot CLI', copilot]] as const)('%s: a substitution does not hide a root disk usage and an escaped one is text', async (_host, payload) => {
    expect(denied(await relayInProcess('pre_tool_use', payload('du -sh $(true) /')))).toBe(true)
    expect(denied(await relayInProcess('pre_tool_use', payload('F=package.json; tail -n +$((1+1)) "$F"')))).toBe(false)
    expect(denied(await relayInProcess('pre_tool_use', payload('echo "run \\$(\\$x.Id) first"')))).toBe(false)
    expect(denied(await relayInProcess('pre_tool_use', payload('echo $(find / -name x)')))).toBe(true)
  })
})
