// Provenance: every command string is HAND-DERIVED test data, passed as a string to the scanner and never run. The refused rows follow the rule's own definition (a recursive tool started at a root or home folder after a `cd`; `||` runs its right side only when the left side failed: https://www.gnu.org/software/bash/manual/html_node/Lists.html; a glob in a path word is expanded by the shell: https://www.gnu.org/software/bash/manual/html_node/Filename-Expansion.html). The hook payload envelopes are HAND-DERIVED inline objects: the Claude Code one uses the field names of https://code.claude.com/docs/en/hooks.md, and the Copilot one is the event after the shim in src/bridges/copilot_cli.ts has renamed its tool to Bash. The home folders are synthetic names; no real folder is read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { relayInProcess } from '../src/relay.js'
import { invalidateConfigCache } from '../src/config.js'
import { detectUnboundedWalk, type WalkContext } from '../src/unbounded_walk.js'

const POSIX: WalkContext = { windows: false, powershell: false }

function form(command: string, ctx: WalkContext = POSIX, startsAtRoot = false): string | null {
  return detectUnboundedWalk(command, ctx, 0, startsAtRoot)?.form ?? null
}

describe('detectUnboundedWalk -- bug 3a, a cd before || reaches the later statements', () => {
  it('refuses a search after a cd to the home folder that is followed by ||', () => {
    expect(form('cd ~ || exit 1; find . -name x')).toBe('find')
    expect(form('cd / || exit 1\nfind . -name x')).toBe('find')
  })

  it('lets a search through after a cd to a project that is followed by ||, also in a session opened at a root', () => {
    expect(form('cd /proj || exit 1; find . -name x')).toBeNull()
    expect(form('cd /proj || exit 1; find . -name x', POSIX, true)).toBeNull()
    expect(form('cd ~ && cd /proj || exit 1; find . -name x')).toBeNull()
  })

  it('keeps ignoring the cd for the one command right after the ||', () => {
    expect(form('cd / || find . -name x')).toBeNull()
    expect(form('cd / || find')).toBeNull()
    expect(form('cd /proj || find . -name x', POSIX, true)).toBe('find')
  })

  it('treats the root as possible when the command after the || changes folder too', () => {
    expect(form('cd / || cd /proj; find . -name x')).toBe('find')
  })
})

describe('detectUnboundedWalk -- bug 3b, a glob in the first segment from a root', () => {
  it('refuses a disk usage of a glob after a cd to a root', () => {
    expect(form('cd / && du -sh *')).toBe('du')
    expect(form('cd / && du -sh */x')).toBe('du')
    expect(form('cd / && du -sh [a-z]*')).toBe('du')
    expect(form('cd / && du -sh {a,b}*')).toBe('du')
  })

  it('lets through a quoted glob, a glob below a named folder and any glob away from a root', () => {
    expect(form('cd / && du -sh "*"')).toBeNull()
    expect(form('cd / && du -sh src/*')).toBeNull()
    expect(form('cd /proj && du -sh *')).toBeNull()
    expect(form('du -sh *')).toBeNull()
  })
})

describe('detectUnboundedWalk -- bug 3c, the home folder by its full path', () => {
  const WIN: WalkContext = { windows: true, powershell: false, home: 'C:\\Users\\tgtest' }
  const LINUX: WalkContext = { windows: false, powershell: false, home: '/home/tgtest' }

  it.each([
    ['cd /c/Users/tgtest || exit 1; find . -name x'],
    ['cd /mnt/c/Users/tgtest/ && find . -name x'],
    ['cd C:/Users/tgtest && find . -name x'],
    ['cd C:\\Users\\tgtest && find . -name x'],
    ['cd "c:\\users\\TGTEST" && find . -name x'],
  ])('refuses on Windows after %s', (command) => {
    expect(form(command, WIN)).toBe('find')
  })

  it('refuses on POSIX after a cd to the full path', () => {
    expect(form('cd /home/tgtest || exit 1; find . -name x', LINUX)).toBe('find')
    expect(form('cd /home/tgtest/ && find . -name x', LINUX)).toBe('find')
  })

  it('lets a folder inside the home folder through, and a lookalike', () => {
    expect(form('cd /c/Users/tgtest/proj && find . -name x', WIN)).toBeNull()
    expect(form('cd C:\\Users\\tgtest2 && find . -name x', WIN)).toBeNull()
    expect(form('cd /home/tgtest/proj || exit 1; find . -name x', LINUX)).toBeNull()
    expect(form('cd /home/tgtest2 && find . -name x', LINUX)).toBeNull()
  })

  it('keeps the case of a POSIX path', () => {
    expect(form('cd /home/TGTEST && find . -name x', LINUX)).toBeNull()
  })

  it('knows no home folder when none is passed', () => {
    expect(form('cd /home/tgtest && find . -name x', POSIX)).toBeNull()
  })
})

describe('the pre_tool_use hook entry, Claude Code and Copilot CLI, folder rows', () => {
  const realPlatform = process.platform
  let project: string
  let seq = 0

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'tg-walk-folder-'))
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

  const session = (): string => `walk-folder-${(seq += 1)}-${Math.random().toString(36).slice(2, 10)}`

  function claude(command: string, cwd = project): Record<string, unknown> {
    return { session_id: session(), transcript_path: join(project, 'transcript.jsonl'), cwd, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'toolu_walk_folder' }
  }

  // The shim has already turned Copilot's `bash` and `powershell` into `Bash` when the relay sees the event.
  function copilot(command: string, cwd = project): Record<string, unknown> {
    return { session_id: session(), cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }
  }

  const denied = (out: string): boolean => (JSON.parse(out) as { decision?: string }).decision === 'block'

  function setHome(platform: string, home: string): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
  }

  it.each([['Claude Code', claude], ['Copilot CLI', copilot]] as const)('%s: a cd to the home folder or exit, then a search of the current folder', async (_host, payload) => {
    setHome('linux', '/home/tgtest')
    expect(denied(await relayInProcess('pre_tool_use', payload('cd /home/tgtest || exit 1; find . -name x')))).toBe(true)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd ~ || exit 1; find . -name x')))).toBe(true)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd /home/tgtest/proj || exit 1; find . -name x')))).toBe(false)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd / && du -sh *')))).toBe(true)
  })

  it.each([['Claude Code', claude], ['Copilot CLI', copilot]] as const)('%s: a cd to a project or exit is allowed in a session opened in the home folder', async (_host, payload) => {
    setHome('linux', '/home/tgtest')
    expect(denied(await relayInProcess('pre_tool_use', payload('cd /srv/proj || exit 1; find . -name x', '/home/tgtest')))).toBe(false)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd /srv/proj || exit 1; find . -name x')))).toBe(false)
    expect(denied(await relayInProcess('pre_tool_use', payload('find . -name x', '/home/tgtest')))).toBe(true)
  })

  it.each([['Claude Code', claude], ['Copilot CLI', copilot]] as const)('%s: the Git Bash and Windows spellings of the home folder', async (_host, payload) => {
    setHome('win32', 'C:\\Users\\tgtest')
    expect(denied(await relayInProcess('pre_tool_use', payload('cd /c/Users/tgtest || exit 1; find . -name x')))).toBe(true)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd C:\\Users\\tgtest && find . -name x')))).toBe(true)
    expect(denied(await relayInProcess('pre_tool_use', payload('cd /c/Users/tgtest/proj && find . -name x')))).toBe(false)
  })
})
