/** Phase 3 — wiring the bash-output compression framework into the pre_tool_use hook. A recognized build/test command with no cached prior output is rewritten to run through `token-goat compress`, so its output is structurally compressed before it reaches the model. Two layers, per the project's injected-seam discipline: 1. In-process unit tests of `preBashHandler` / `postBashHandler` / `serializeOutput` — the rewrite decision, field preservation, the cd prefix, the env + disabled-filter opt-outs, and the post-hook unwrap that keeps recall keyed on the original command. 2. A built-bundle e2e that pipes a real `PreToolUse` payload through `dist/token-goat.mjs hook pre_tool_use` and asserts the exact wire JSON (`hookSpecificOutput.{hookEventName,permissionDecision,updatedInput}`). This is the authoritative coverage: a wrong wire shape silently disables the feature in production, which an in-process test cannot catch. The unit tests need a writable config to exercise the `disabled_filters` branch, so `configPath()` is redirected (hoisted vi.mock) to a per-test temp file — the same pattern tests/config.test.ts uses. */
import { tempConfigPath } from './helpers/temp-config.js'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const _testConfigPath = tempConfigPath('tg-compress-rewrite-config.toml')
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

const gitSeam = vi.hoisted(() => ({ canned: null as CannedGit | null }))
vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => (gitSeam.canned === null ? actual.runGit(args, opts) : (cannedFingerprintAnswer(gitSeam.canned, opts?.cwd, args) ?? KILLED_GIT)),
  }
})
afterEach(() => {
  gitSeam.canned = null
})

import type { HookEvent } from '../src/hook_registry.js'
import { serializeOutput } from '../src/hook_registry.js'
import { hasShellStateStatement } from '../src/bash_extractors.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { stripTrailingStderrRedirect, unwrapCompressCommand } from '../src/hooks_bash_commands.js'
import { invalidateConfigCache } from '../src/config.js'
import { clearModuleCaches } from '../src/reset.js'

import { BUNDLE } from './helpers/bundle.js'
import { KILLED_GIT, cannedFingerprintAnswer, cannedGit } from './helpers/canned_git.js'
import type { CannedGit } from './helpers/canned_git.js'
import type * as UtilModule from '../src/util.js'
import { makeHookEvent } from './helpers/hook-event.js'

function preEvent(toolInput: Record<string, unknown>, cwd?: string): HookEvent {
  return makeHookEvent({
    toolName: 'Bash',
    toolInput,
    sessionId: 's',
    raw: { tool_name: 'Bash', tool_input: toolInput, ...(cwd !== undefined ? { cwd } : {}) },
  })
}

function postEvent(command: string, output: string, cwd?: string): HookEvent {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId: 's',
    raw: { tool_name: 'Bash', tool_input: { command }, tool_response: output, ...(cwd !== undefined ? { cwd } : {}) },
  })
}

const ORIG_BC = process.env['TOKEN_GOAT_BASH_COMPRESS']

beforeEach(() => {
  clearModuleCaches()
  try {
    fs.unlinkSync(_testConfigPath)
  } catch {
    // no config file → defaults (enabled, no disabled filters)
  }
  // Ensure compression is on by default for these tests, regardless of the ambient shell (the dev may run the suite with the opt-out exported).
  delete process.env['TOKEN_GOAT_BASH_COMPRESS']
  invalidateConfigCache()
})

afterEach(() => {
  if (ORIG_BC === undefined) delete process.env['TOKEN_GOAT_BASH_COMPRESS']
  else process.env['TOKEN_GOAT_BASH_COMPRESS'] = ORIG_BC
  invalidateConfigCache()
})

afterAll(() => {
  try {
    fs.unlinkSync(_testConfigPath)
  } catch {
    // ignore
  }
})

describe('serializeOutput: rewriteInput', () => {
  it('leaves permissionDecision out unless the rewrite was proven not to skip a prompt', () => {
    // FORMAT-DERIVED: https://code.claude.com/docs/en/hooks (PreToolUse updatedInput; permissionDecision is optional and an "allow" bypasses the permission prompt).
    const json = serializeOutput({ hookType: 'rewriteInput', updatedInput: { command: 'token-goat compress -f generic -c \'cargo build\'' }, approve: false }, 'pre_tool_use', 'claudecode')
    expect(JSON.parse(json)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'token-goat compress -f generic -c \'cargo build\'' } } })
  })

  it('emits the PreToolUse updatedInput wire shape with allow when approved', () => {
    const json = serializeOutput(
      {
        hookType: 'rewriteInput',
        updatedInput: { command: 'token-goat compress -f generic -c \'cargo build\'', description: 'build' },
        approve: true,
      },
      'pre_tool_use',
      'claudecode',
    )
    expect(JSON.parse(json)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: {
          command: 'token-goat compress -f generic -c \'cargo build\'',
          description: 'build',
        },
      },
    })
  })
})

describe('preBashHandler: compression rewrite', () => {
  it.each([
    'token-goat compress -c "cargo build"',
    'token-goat bash -c "cargo build"',
    'token-goat run -c "cargo build"',
    'token-goat read src/cli.ts::cmdCompress',
    'token-goat outline src/cli.ts',
    'token-goat section "docs/cli.md::CLI"',
    'tg compress -c "cargo build"',
    'tg outline src/cli.ts',
    'npx token-goat compress -c "cargo build"',
    'npx token-goat outline src/cli.ts',
    'cd /repo && token-goat compress -c "cargo build"',
    'FOO=bar tg compress -c "cargo build"',
    '  token-goat compress -c "cargo build"',
    'token-goat',
    'tg',
    'npx token-goat',
  ])('does not wrap an existing token-goat invocation: %s', (command) => {
    expect(preBashHandler(preEvent({ command })).hookType).not.toBe('rewriteInput')
  })

  // PROVENANCE: HAND-DERIVED. VS Code's run_in_terminal payload does not name the terminal's shell, so no quoting of the wrapped command is safe there; the end-to-end version of this is tests/vscode_terminal_never_rewritten.test.ts.
  it('never wraps a VS Code command, quoted or not, while the same command still wraps on Claude Code', () => {
    const quoted = preBashHandler(makeHookEvent({ toolName: 'Bash', toolInput: { command: "cargo build --message-format 'short'" }, sessionId: 's', raw: { tool_name: 'Bash', _tg_harness: 'vscode' } }))
    expect(quoted.hookType).not.toBe('rewriteInput')
    const plain = preBashHandler(makeHookEvent({ toolName: 'Bash', toolInput: { command: 'cargo build' }, sessionId: 's', raw: { tool_name: 'Bash', _tg_harness: 'vscode' } }))
    expect(plain.hookType).not.toBe('rewriteInput')
    const claude = preBashHandler(preEvent({ command: "cargo build --message-format 'short'" }))
    expect(claude.hookType).toBe('rewriteInput')
  })

  it('wraps a clean build command with no cached output', () => {
    const result = preBashHandler(preEvent({ command: 'cargo build' }))
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(result.updatedInput['command']).toBe("token-goat compress -f cargo --timeout 600 -c 'cargo build'")
    }
  })

  it('preserves every other tool_input field (description, timeout)', () => {
    const result = preBashHandler(
      preEvent({ command: 'go build ./...', description: 'compile', timeout: 120000 }),
    )
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(result.updatedInput['description']).toBe('compile')
      expect(result.updatedInput['timeout']).toBe(120000)
      expect(result.updatedInput['command']).toBe("token-goat compress -f go --timeout 600 -c 'go build ./...'")
    }
  })

  it('keeps a cd prefix outside the wrapper, so the folder change reaches the next call', () => {
    const result = preBashHandler(preEvent({ command: 'cd /repo && cargo test' }))
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(result.updatedInput['command']).toBe('cd /repo && token-goat compress -f cargo --timeout 600 -c \'cargo test\'')
    }
  })

  it('wraps a subshell cd, whose change does not leak out of the group', () => {
    const result = preBashHandler(preEvent({ command: '(cd /repo && cargo test)' }))
    expect(result.hookType).toBe('rewriteInput')
  })

  // HAND-DERIVED. A `cd`, `pushd` or `export` run inside the wrapper's child shell dies with it, so the next call on the harness shell stays in the old folder (tests/hooks_bash.test.ts:5115 records the main-thread shell moving on a cd).
  it.each([
    'export RUSTFLAGS=-Dwarnings && cargo test',
    'cd /repo && export RUSTFLAGS=-Dwarnings && cargo test',
  ])('does not wrap a line whose shell state would die with the wrapper: %s', (command) => {
    expect(preBashHandler(preEvent({ command })).hookType).not.toBe('rewriteInput')
  })

  // HAND-DERIVED from the shell's word rules (POSIX sh: an assignment prefix precedes the command word; quotes and a backslash remove themselves from a word). Each row changes the shell's folder, exports or options, so the wrapper must not run it.
  it.each([
    'FOO=1 cd x',
    'FOO=1 export A=1',
    'cd x && FOO=1 cd y',
    '\\cd x',
    '"cd" x',
    'command cd x',
    'builtin cd x',
    'FOO="a b" cd x',
    'FOO=1',
    'CI=1 command cd x',
    'command -p cd x',
    'builtin export A=1',
    'exec 3>file',
    'exec>file && npm test',
    'exec 3<in && npm test',
    'exec >>log && npm test',
    'exec>>log; npm test',
    'exec {fd}>file',
    'exec {fd}<in && npm test',
    'exec {fd}>>log; npm test',
    'exec {fd}<>file && npm test',
  ])('classifies a line whose shell state would die with the wrapper as state: %s', (line) => {
    expect(hasShellStateStatement(line)).toBe(true)
  })

  // HAND-DERIVED. These lines change no shell state; they stay unflagged, so their build commands still wrap. `command` and `exec` run their operand in the same shell, so a plain operand, or a query with -v, does not flag them.
  it.each([
    'FOO=1 npm test',
    'FOO="a b" npm test',
    'env FOO=1 cd x',
    'echo cd',
    '(cd x && ls)',
    'CI=1 command npm test',
    'command npm test',
    'builtin ls',
    'exec npm test',
    'command -v cd',
    'node exec>file',
    'docker exec x ls',
    'exec {a,b}>file',
    'exec {1x}>file',
    'exec {fd} npm test',
  ])(
    'classifies a line with no shell state change as no state: %s',
    (line) => {
      expect(hasShellStateStatement(line)).toBe(false)
    },
  )

  // HAND-DERIVED. Copilot CLI payload (tool_name powershell, _tg_harness copilot_cli). The location change stays in front of the wrapper, as on bash, so the next call keeps the folder.
  it.skipIf(process.platform !== 'win32')('keeps a PowerShell location change in front of the wrapper, so the next call keeps it', () => {
    const command = 'cd C:\\repo; Invoke-Pester -Path .\\tests\\x.Tests.ps1'
    const event = makeHookEvent({
      toolName: 'Bash',
      toolInput: { command },
      sessionId: 's',
      raw: { tool_name: 'powershell', tool_input: { command }, _tg_harness: 'copilot_cli' },
    })
    const result = preBashHandler(event)
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      const rewritten = String(result.updatedInput['command'])
      expect(rewritten).toMatch(/^cd C:\\repo; token-goat compress -f powershell --timeout 600 --shell pwsh --cmd-b64 [A-Za-z0-9+/=]+$/)
      const b64 = /--cmd-b64 (\S+)$/.exec(rewritten)?.[1] ?? ''
      expect(Buffer.from(b64, 'base64').toString('utf8')).toBe('Invoke-Pester -Path .\\tests\\x.Tests.ps1')
    }
  })

  // HAND-DERIVED. A `Set-Location` head is the same folder change in PowerShell (Copilot CLI payload, as above).
  it.skipIf(process.platform !== 'win32')('keeps a Set-Location head in front of the PowerShell wrapper', () => {
    const command = 'Set-Location C:\\repo; Invoke-Pester -Path .\\tests\\x.Tests.ps1'
    const event = makeHookEvent({
      toolName: 'Bash',
      toolInput: { command },
      sessionId: 's',
      raw: { tool_name: 'powershell', tool_input: { command }, _tg_harness: 'copilot_cli' },
    })
    const result = preBashHandler(event)
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(String(result.updatedInput['command']).startsWith('Set-Location C:\\repo; token-goat compress -f powershell')).toBe(true)
    }
  })

  // HAND-DERIVED. A capped interpreter read (`python -c` opening a file) keeps a PowerShell Set-Location head in front of its wrapper, so the folder change survives the read.
  it.skipIf(process.platform !== 'win32')('keeps a PowerShell Set-Location head in front of a capped interpreter read', () => {
    const command = `Set-Location C:\\repo; python -c "import json; print(json.load(open('r.json')))"`
    const event = makeHookEvent({
      toolName: 'Bash',
      toolInput: { command },
      sessionId: 's',
      raw: { tool_name: 'powershell', tool_input: { command }, _tg_harness: 'copilot_cli' },
    })
    const result = preBashHandler(event)
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(String(result.updatedInput['command']).startsWith('Set-Location C:\\repo; token-goat compress -f passthrough')).toBe(true)
    }
  })

  // HAND-DERIVED. Runs the rewritten line in real Windows PowerShell with a stub `token-goat` on PATH: the folder change must survive the call, and the stub (the wrapper) must run.
  it.skipIf(process.platform !== 'win32')('runs a rewritten PowerShell location change in real PowerShell, keeping the folder', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pwsh-head-'))
    try {
      const stubDir = path.join(scratch, 'bin')
      const target = path.join(scratch, 'target')
      fs.mkdirSync(stubDir)
      fs.mkdirSync(target)
      fs.writeFileSync(path.join(stubDir, 'token-goat.cmd'), '@echo off\r\necho STUB-RAN\r\n')
      const command = `cd "${target}"; Invoke-Pester -Path x`
      const event = makeHookEvent({
        toolName: 'Bash',
        toolInput: { command },
        sessionId: 's',
        raw: { tool_name: 'powershell', tool_input: { command }, _tg_harness: 'copilot_cli' },
      })
      const result = preBashHandler(event)
      expect(result.hookType).toBe('rewriteInput')
      if (result.hookType !== 'rewriteInput') return
      const script = `${String(result.updatedInput['command'])}\n(Get-Location).Path`
      const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        env: { ...process.env, [pathKey]: `${stubDir};${process.env[pathKey] ?? ''}` },
        encoding: 'utf8',
        timeout: 60000,
      })
      expect(run.stdout).toContain('STUB-RAN')
      // A CI temp path can print as an 8.3 short name (RUNNER~1): compare what each spelling names.
      const printed = run.stdout.trim().split(/\r?\n/).pop() ?? ''
      expect(fs.realpathSync.native(printed)).toBe(fs.realpathSync.native(target))
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('does not wrap a piped command (only single commands are compressible)', () => {
    const result = preBashHandler(preEvent({ command: 'cargo build | tail -5' }))
    expect(result.hookType).toBe('pass')
  })

  it('does not wrap a non-build command', () => {
    const result = preBashHandler(preEvent({ command: 'echo hello' }))
    expect(result.hookType).toBe('pass')
  })

  it('respects TOKEN_GOAT_BASH_COMPRESS=0 (no rewrite)', () => {
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    invalidateConfigCache()
    const result = preBashHandler(preEvent({ command: 'cargo build' }))
    expect(result.hookType).toBe('pass')
  })

  // PROVENANCE: HAND-DERIVED. The hook reads its own environment, so a prefix on the command never reached it and `TOKEN_GOAT_BASH_COMPRESS=0 cargo build` was wrapped and compressed like the bare command.
  it.each([
    'TOKEN_GOAT_BASH_COMPRESS=0 cargo build',
    'TOKEN_GOAT_BASH_COMPRESS=off cargo build',
    'FOO=1 TOKEN_GOAT_BASH_COMPRESS=false cargo build',
    'env -i TOKEN_GOAT_BASH_COMPRESS=no cargo build',
  ])('respects an inline opt-out prefix on the command itself: %s', (command) => {
    expect(preBashHandler(preEvent({ command })).hookType).toBe('pass')
  })

  // HAND-DERIVED. This passed untouched only while the assignment hid `cargo test` from every gate; seen now, it gets what `cargo test` under the environment's opt-out gets: no wrapper, and the budget advice the wrapper's own timeout would otherwise stand in for.
  it('keeps the wrapper off a test runner behind an inline opt-out, leaving the budget advice its bare spelling meets', () => {
    const result = preBashHandler(preEvent({ command: 'cd /repo && TOKEN_GOAT_BASH_COMPRESS=0 cargo test' }))
    expect(result.hookType).toBe('context')
    if (result.hookType === 'context') expect(result.context).toContain('no targeted selector or explicit timeout')
    clearModuleCaches()
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    invalidateConfigCache()
    expect(preBashHandler(preEvent({ command: 'cd /repo && cargo test' }))).toEqual(result)
  })

  it.each([
    'TOKEN_GOAT_BASH_COMPRESS=1 cargo build',
    "cargo build --features 'TOKEN_GOAT_BASH_COMPRESS=0'",
  ])('still wraps a command whose mention of the variable does not switch it off: %s', (command) => {
    expect(preBashHandler(preEvent({ command })).hookType).toBe('rewriteInput')
  })

  it('respects a disabled filter in config (no rewrite)', () => {
    fs.writeFileSync(_testConfigPath, '[bash_compress]\ndisabled_filters = ["cargo"]\n')
    invalidateConfigCache()
    const result = preBashHandler(preEvent({ command: 'cargo build' }))
    expect(result.hookType).toBe('pass')
  })

  it('wraps a command with a trailing 2>&1, and the wrapped command keeps the redirect so interleaving survives', () => {
    const result = preBashHandler(preEvent({ command: 'npm test 2>&1' }))
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      const wrapped = result.updatedInput['command']
      expect(wrapped).toContain('token-goat compress')
      expect(wrapped).toContain('2>&1')
    }
  })

  it('does not wrap a command with both a file redirect and a trailing 2>&1', () => {
    const result = preBashHandler(preEvent({ command: 'npm test > out.txt 2>&1' }))
    expect(result.hookType).toBe('pass')
  })

  it.each([
    'npm test 2>/dev/null',
    'npm test 2> /dev/null',
  ])('wraps a trailing 2>/dev/null: %s', (command) => {
    const result = preBashHandler(preEvent({ command }))
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(result.updatedInput['command']).toContain('token-goat compress')
      expect(result.updatedInput['command']).toContain(`-c '${command}'`)
    }
  })

  it.each([
    'npm test 2>out.txt',
    'npm test 2>/dev/nullx',
    'npm test 2>/dev/null | head',
    'npm test >/dev/null 2>&1',
  ])('does not wrap an unstripped redirect: %s', (command) => {
    const result = preBashHandler(preEvent({ command }))
    expect(result.hookType).toBe('pass')
  })

  it('does not wrap a stdout-to-stderr redirect (1>&2)', () => {
    const result = preBashHandler(preEvent({ command: 'npm test 1>&2' }))
    expect(result.hookType).toBe('pass')
  })

  it('does not wrap a piped command even when the pipe follows a trailing-looking 2>&1', () => {
    const result = preBashHandler(preEvent({ command: 'npm test 2>&1 | tail -5' }))
    expect(result.hookType).toBe('pass')
  })

  it('does not wrap a chained command with && after 2>&1', () => {
    const result = preBashHandler(preEvent({ command: 'npm test && echo done' }))
    expect(result.hookType).toBe('pass')
  })

  // `rollup` matches BUILD_COMMAND_PATTERNS but has no specific ToolFilter registered, so it falls through detectFromCommand to the generic-filter gate (isCompressibleSingleCommand), which used to check `cmd.includes('|')`/`cmd.includes(';')` directly instead of the quote-aware hasUnquotedOperator every other single-command gate in this file uses (see detectFromCommand in tool_filters/dispatch.ts). A single command whose only `|`/`;` sits inside a quoted argument was wrongly treated as a pipeline/compound and left uncompressed.
  it('wraps a single command whose only pipe character sits inside a quoted argument', () => {
    const result = preBashHandler(preEvent({ command: "rollup -c rollup.config.js --environment PATTERN='foo|bar'" }))
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(result.updatedInput['command']).toBe("token-goat compress -f generic --timeout 600 -c 'rollup -c rollup.config.js --environment PATTERN='\\''foo|bar'\\'''")
    }
  })

  it('wraps a single command whose only semicolon sits inside a quoted argument', () => {
    const result = preBashHandler(preEvent({ command: "rollup -c rollup.config.js --environment PATTERN='foo;bar'" }))
    expect(result.hookType).toBe('rewriteInput')
  })

  it('wraps a single command whose only && sits inside a quoted argument', () => {
    const result = preBashHandler(preEvent({ command: "rollup -c rollup.config.js --environment PATTERN='foo && bar'" }))
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(result.updatedInput['command']).toContain('token-goat compress -f generic')
    }
  })
})

describe('stripTrailingStderrRedirect', () => {
  it('strips a trailing 2>&1', () => {
    expect(stripTrailingStderrRedirect('npm test 2>&1')).toBe('npm test')
  })

  it('strips a 2>&1 with no whitespace before it, as it does today', () => {
    expect(stripTrailingStderrRedirect('npm test2>&1')).toBe('npm test')
  })

  it('leaves a command with no trailing 2>&1 unchanged', () => {
    expect(stripTrailingStderrRedirect('npm test')).toBe('npm test')
  })

  it('falls back to the original string when stripping would empty it', () => {
    expect(stripTrailingStderrRedirect('2>&1')).toBe('2>&1')
  })

  it.each([
    ['npm test 2>/dev/null', 'npm test'],
    ['npm test 2> /dev/null', 'npm test'],
    ['npm test 2>out.txt', 'npm test 2>out.txt'],
    ['npm test 2>/dev/nullx', 'npm test 2>/dev/nullx'],
    ['npm test2>/dev/null', 'npm test2>/dev/null'],
    ['echo "x 2>/dev/null"', 'echo "x 2>/dev/null"'],
    ['echo "a 2>&1"', 'echo "a 2>&1"'],
  ])('strips only a whitespace-preceded trailing 2>/dev/null: %s', (cmd, expected) => {
    expect(stripTrailingStderrRedirect(cmd)).toBe(expected)
  })
})

describe('rewrite ↔ recall interaction', () => {
  it('unwraps a base64-encoded compress command', () => {
    const original = `printf "hello" && echo 'world'`
    const payload = Buffer.from(original, 'utf8').toString('base64')

    expect(unwrapCompressCommand(`token-goat compress -f generic --cmd-b64 ${payload}`)).toBe(original)
  })

  it('unwraps a base64-encoded compress command with --shell pwsh', () => {
    const original = 'Invoke-Pester -Path tests\\CapMvrisPipeline.Tests.ps1'
    const payload = Buffer.from(original, 'utf8').toString('base64')

    expect(unwrapCompressCommand(`token-goat compress -f powershell --timeout 600 --shell pwsh --cmd-b64 ${payload}`)).toBe(original)
  })

  // HAND-DERIVED. The rewritten line keeps its Set-Location head in front of the wrapper; the post hook recovers the original line with that head.
  it('recovers the original line behind a PowerShell Set-Location head', () => {
    const original = 'Invoke-Pester -Path tests\\CapMvrisPipeline.Tests.ps1'
    const payload = Buffer.from(original, 'utf8').toString('base64')

    expect(unwrapCompressCommand(`Set-Location C:\\repo; token-goat compress -f powershell --timeout 600 --shell pwsh --cmd-b64 ${payload}`)).toBe(`Set-Location C:\\repo; ${original}`)
  })

  it.skipIf(process.platform !== 'win32')('wraps a PowerShell harness command on Windows with --shell pwsh and base64 payload', () => {
    const original = 'Invoke-Pester -Path .\\tests\\CapMvris.Tests.ps1'
    const payload = Buffer.from(original, 'utf8').toString('base64')

    const event = makeHookEvent({
      toolName: 'Bash',
      toolInput: { command: original },
      sessionId: 's',
      raw: { tool_name: 'powershell', tool_input: { command: original }, _tg_harness: 'copilot_cli' },
    })

    const result = preBashHandler(event)
    expect(result.hookType).toBe('rewriteInput')
    if (result.hookType === 'rewriteInput') {
      expect(result.updatedInput['command']).toBe(`token-goat compress -f powershell --timeout 600 --shell pwsh --cmd-b64 ${payload}`)
    }
  })

  it.skipIf(process.platform !== 'win32')('refuses to wrap a PowerShell command if base64 command length exceeds 24000 characters', () => {
    const hugeCmd = 'Write-Output ' + 'a'.repeat(25000)
    const event = makeHookEvent({
      toolName: 'Bash',
      toolInput: { command: hugeCmd },
      sessionId: 's',
      raw: { tool_name: 'powershell', tool_input: { command: hugeCmd }, _tg_harness: 'copilot_cli' },
    })

    const result = preBashHandler(event)
    expect(result.hookType).not.toBe('rewriteInput')
  })

  // HAND-DERIVED. The wrapper keeps its leading `cd DIR &&` outside itself, so the post hook must restore that head to the original command.
  it('unwraps a compress wrapper behind a cd head back to the full original command', () => {
    expect(unwrapCompressCommand("cd /repo && token-goat compress -f cargo --timeout 600 -c 'cargo test'")).toBe('cd /repo && cargo test')
  })

  it('post-hook unwraps the compress wrapper so recall keys on the original command', async () => {
    // A build entry is recalled only when its git fingerprint is known; the canned state gives it one.
    gitSeam.canned = cannedGit()
    const original = 'cargo build'
    const wrapped = "token-goat compress -f generic -c 'cargo build'"
    // Simulate the harness running the *rewritten* command and the post-hook seeing the wrapper with the compressed output.
    const compressedOutput = 'Compiling foo v0.1.0\n' + 'x'.repeat(800) + '\n'
    await postBashHandler(postEvent(wrapped, compressedOutput, process.cwd()))

    // A later run of the ORIGINAL command must find the cached output and recall it — proving the post-hook keyed on `cargo build`, not the wrapper. With compression off nothing can wrap the run, so the hint is what is left.
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    const result = preBashHandler(preEvent({ command: original }, process.cwd()))
    expect(result.hookType).toBe('context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('token-goat bash-output')
    }
  })

  // HAND-DERIVED. A repeated recognized command used to get the recall hint alone, so the second run arrived raw; it is wrapped now, and the hint stays for a run that cannot be wrapped.
  it('wraps a repeated recognized command instead of only hinting, and still hints when wrapping is off', async () => {
    gitSeam.canned = cannedGit()
    await postBashHandler(postEvent("token-goat compress -f generic -c 'cargo build'", 'Compiling foo v0.1.0\n' + 'x'.repeat(800) + '\n', process.cwd()))
    const repeat = preBashHandler(preEvent({ command: 'cargo build' }, process.cwd()))
    expect(repeat.hookType).toBe('rewriteInput')
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    expect(preBashHandler(preEvent({ command: 'cargo build' }, process.cwd())).hookType).toBe('context')
  })

  // HAND-DERIVED. The monitoring recall hint (a cached `node scripts/*.mjs` run) is also followed by a raw run, so it wraps first as well.
  it('wraps a repeated monitoring command before falling back to its recall hint', async () => {
    gitSeam.canned = cannedGit()
    const cmd = 'npx next build'
    await postBashHandler(postEvent(cmd, 'test result: ok. 3 passed\n' + 'y'.repeat(800) + '\n', process.cwd()))
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    const hinted = preBashHandler(preEvent({ command: cmd }, process.cwd()))
    expect(hinted.hookType).toBe('context')
    delete process.env['TOKEN_GOAT_BASH_COMPRESS']
    invalidateConfigCache()
    const again = preBashHandler(preEvent({ command: cmd }, process.cwd()))
    expect(again.hookType).not.toBe('context')
  })
})

describe('compression rewrite (built-bundle e2e)', () => {
  let tgHome: string

  beforeAll(() => {
    tgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compress-e2e-home-'))
  }, 120_000)

  afterAll(() => {
    try {
      fs.rmSync(tgHome, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  })

  function runHook(payload: unknown, extraEnv: NodeJS.ProcessEnv = {}): { stdout: string; status: number | null } {
    const res = spawnSync(process.execPath, [BUNDLE, 'hook', 'pre_tool_use'], {
      // Fresh isolated home → empty session store → no cache → the rewrite fires.
      env: { ...process.env, TOKEN_GOAT_HOME: tgHome, LOCALAPPDATA: tgHome, XDG_DATA_HOME: tgHome, ...extraEnv },
      input: JSON.stringify(payload),
      encoding: 'utf8',
      cwd: tgHome,
    })
    return { stdout: res.stdout ?? '', status: res.status }
  }

  it('rewrites a build command to the compress wrapper with the correct wire shape, leaving the permission decision to Claude Code', () => {
    // `go build ./...` is a recognized build command not cached by any other test in this file, so the bundle's pre-hook produces a rewrite. No settings file allows it and it is not a read-only command, so the original would prompt in default mode: the rewrite must not answer allow for it (https://code.claude.com/docs/en/hooks, PreToolUse decision control). The cwd is the sandbox home, so no developer `.claude` settings decide the outcome.
    const out = runHook({
      session_id: 'e2e-compress',
      tool_name: 'Bash',
      cwd: tgHome,
      permission_mode: 'default',
      tool_input: { command: 'go build ./...' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: {
        hookEventName?: string
        permissionDecision?: string
        updatedInput?: { command?: string }
      }
    }
    expect(parsed.hookSpecificOutput?.hookEventName).toBe('PreToolUse')
    expect(parsed.hookSpecificOutput?.permissionDecision).toBeUndefined()
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f go --timeout 7200 -c 'go build ./...'",
    )
  })

  // FORMAT-DERIVED from https://developers.openai.com/codex/rules (a forbidden prefix_rule in CODEX_HOME/rules/*.rules blocks a command whose words start with its pattern): the shipped bundle loads Codex's rules check through its dynamic import before the rewrite decision, so a rule for the original stops the wrapper that would hide it. The payload's cwd is the filesystem root because Codex rules are also read from every .codex folder above the cwd, and the temp directory sits under the developer's own home and its real rules.
  it('on Codex, rewrites a build command only while no rules file names it', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compress-e2e-codex-'))
    try {
      fs.mkdirSync(path.join(codexHome, 'rules'))
      const run = (): { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { command?: string } } } => {
        const res = spawnSync(process.execPath, [BUNDLE, 'hook', 'pre_tool_use'], {
          env: { ...process.env, TOKEN_GOAT_HOME: tgHome, LOCALAPPDATA: tgHome, XDG_DATA_HOME: tgHome, TOKEN_GOAT_HARNESS_OVERRIDE: 'codex', CODEX_HOME: codexHome },
          input: JSON.stringify({ session_id: 'e2e-compress-codex', hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: path.parse(tgHome).root, tool_input: { command: 'go vet ./...' } }),
          encoding: 'utf8',
          cwd: tgHome,
        })
        expect(res.status).toBe(0)
        return (res.stdout.trim() === '' ? {} : JSON.parse(res.stdout)) as ReturnType<typeof run>
      }
      const before = run()
      expect(before.hookSpecificOutput?.permissionDecision).toBe('allow')
      expect(before.hookSpecificOutput?.updatedInput?.command).toContain('token-goat compress')
      fs.writeFileSync(path.join(codexHome, 'rules', 'default.rules'), 'prefix_rule(pattern = ["go", "vet"], decision = "forbidden")\n')
      expect(run().hookSpecificOutput?.updatedInput).toBeUndefined()
    } finally {
      fs.rmSync(codexHome, { recursive: true, force: true })
    }
  })

  it('rewrites a registered test-runner command to its specific filter (batch A)', () => {
    // `npx vitest run` must select the registered `vitest` filter, not the `generic` fallback — proving the batch-A registration survives esbuild bundling and detectFromCommand prefers the specific filter.
    const out = runHook({
      session_id: 'e2e-compress-runner',
      tool_name: 'Bash',
      tool_input: { command: 'npx vitest run' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f vitest --timeout 7200 -c 'npx vitest run'",
    )
  })

  it('rewrites a wrapped pytest invocation to the bespoke pytest filter (batch A)', () => {
    // `python -m pytest tests/` must resolve through stripPrefixes to the registered `pytest` filter — proving the batch-A-increment-2 bespoke filter survives esbuild and that two-token launcher prefixes are handled.
    const out = runHook({
      session_id: 'e2e-compress-pytest',
      tool_name: 'Bash',
      tool_input: { command: 'python -m pytest tests/' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f pytest --timeout 7200 -c 'python -m pytest tests/'",
    )
  })

  it('does not rewrite a non-build command (passes through)', () => {
    const out = runHook({
      session_id: 'e2e-compress',
      tool_name: 'Bash',
      tool_input: { command: 'echo hello' },
    })
    expect(out.status).toBe(0)
    expect(out.stdout.trim()).toBe('{}')
  })

  it('rewrites pip install to the pip filter (batch B package-manager filter)', () => {
    // Verifies the batch-B package-manager filters survive esbuild: the pip filter is registered in PACKAGE_MANAGER_FILTERS → spread into TOOL_FILTERS.
    const out = runHook({
      session_id: 'e2e-compress-pip',
      tool_name: 'Bash',
      tool_input: { command: 'pip install requests' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f pip --timeout 7200 -c 'pip install requests'",
    )
  })

  it('rewrites eslint to the eslint filter (batch C linter filter)', () => {
    // Verifies the batch-C linter filters survive esbuild: the eslint filter is registered in LINTER_FILTERS -> spread into TOOL_FILTERS.
    const out = runHook({
      session_id: 'e2e-compress-eslint',
      tool_name: 'Bash',
      tool_input: { command: 'eslint src/' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f eslint --timeout 7200 -c 'eslint src/'",
    )
  })

  it('rewrites git diff to the git-diff filter (batch D vcs filter)', () => {
    // Verifies the batch-D vcs git filters survive esbuild: GitDiffFilter is registered in GIT_FILTERS -> spread into TOOL_FILTERS. git diff is a read-only command Claude Code runs without asking, so the hook would approve its rewrite and withholds that from a terminal session whose claude command line it cannot read; the entry point names a host, whose command line is none of its business.
    const out = runHook({
      session_id: 'e2e-compress-git-diff',
      tool_name: 'Bash',
      tool_input: { command: 'git diff HEAD' },
    }, { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f git-diff --timeout 7200 -c 'git diff HEAD'",
    )
  })

  it('rewrites make to the make filter (batch E build-tool filter)', () => {
    // Verifies the batch-E build filters survive esbuild bundling: MakeFilter is registered in BUILD_FILTERS -> spread into TOOL_FILTERS.
    const out = runHook({
      session_id: 'e2e-compress-make',
      tool_name: 'Bash',
      tool_input: { command: 'make all' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f make --timeout 7200 -c 'make all'",
    )
  })

  it('rewrites cargo build to the cargo filter (batch E build-tool filter)', () => {
    // Verifies CargoFilter specifically survives esbuild and dispatch correctly prefers -f cargo over -f generic for cargo subcommands.
    const out = runHook({
      session_id: 'e2e-compress-cargo',
      tool_name: 'Bash',
      tool_input: { command: 'cargo build --release' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f cargo --timeout 7200 -c 'cargo build --release'",
    )
  })

  it('rewrites docker build to the docker filter (batch F container filter)', () => {
    // Verifies DockerFilter survives esbuild bundling and dispatch produces the correct -f docker rewrite for the built bundle.
    const out = runHook({
      session_id: 'e2e-compress-docker',
      tool_name: 'Bash',
      tool_input: { command: 'docker build .' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f docker --timeout 7200 -c 'docker build .'",
    )
  })

  it('rewrites gh run view --log to the gh-run-log filter (batch H CI filter)', () => {
    // Verifies GhRunLogFilter survives esbuild bundling and dispatch produces the correct -f gh-run-log rewrite — specifically confirming GhRunLogFilter precedes GhFilter in TOOL_FILTERS so --log commands reach the right handler.
    const out = runHook({
      session_id: 'e2e-compress-gh-run-log',
      tool_name: 'Bash',
      tool_input: { command: 'gh run view 1234 --log' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f gh-run-log --timeout 7200 -c 'gh run view 1234 --log'",
    )
  })

  it('rewrites terraform plan to the terraform filter (batch G cloud/IaC filter)', () => {
    // Verifies TerraformFilter survives esbuild bundling and dispatch produces the correct -f terraform rewrite for the built bundle.
    const out = runHook({
      session_id: 'e2e-compress-terraform',
      tool_name: 'Bash',
      tool_input: { command: 'terraform plan' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f terraform --timeout 7200 -c 'terraform plan'",
    )
  })

  it('rewrites aider to the aider filter (batch I AI-CLI filter)', () => {
    // Verifies AiderFilter survives esbuild bundling and dispatch produces the correct -f aider rewrite — the authoritative coverage that the AI-CLI batch is wired through the built bundle.
    const out = runHook({
      session_id: 'e2e-compress-aider',
      tool_name: 'Bash',
      tool_input: { command: 'aider --model claude-3-5-sonnet' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f aider --timeout 7200 -c 'aider --model claude-3-5-sonnet'",
    )
  })

  it('rewrites rg to the rg filter (batch J shell/file filter)', () => {
    // Verifies RgFilter survives esbuild bundling and dispatch produces the correct -f rg rewrite — authoritative coverage that the shell/file batch (SHELL_FILE_FILTERS) is wired through the built bundle.
    const out = runHook({
      session_id: 'e2e-compress-rg',
      tool_name: 'Bash',
      tool_input: { command: 'rg -C 3 TODO src/' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f rg --timeout 7200 -c 'rg -C 3 TODO src/'",
    )
  })


  it('rewrites python script.py to the python filter (batch K1 language filter)', () => {
    // Verifies PythonFilter survives esbuild bundling and dispatch produces the correct -f python rewrite — authoritative coverage that the language-runtime batch (LANGUAGE_FILTERS) is wired through the built bundle.
    const out = runHook({
      session_id: 'e2e-compress-python',
      tool_name: 'Bash',
      tool_input: { command: 'python3 train.py' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f python --timeout 7200 -c 'python3 train.py'",
    )
  })

  it('rewrites psql to the psql filter (batch K2 misc filter)', () => {
    // Authoritative dispatch coverage: PsqlFilter survives esbuild bundling and MISC_FILTERS is wired through the built bundle.
    const out = runHook({
      session_id: 'e2e-compress-psql',
      tool_name: 'Bash',
      tool_input: { command: 'psql -U postgres' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f psql --timeout 7200 -c 'psql -U postgres'",
    )
  })

  it('rewrites playwright test to the playwright filter (batch K2, before bunFilter)', () => {
    // Authoritative dispatch coverage: PlaywrightFilter is registered before BunFilter in TOOL_FILTERS — verified in the built bundle so a registration order mistake would show up here.
    const out = runHook({
      session_id: 'e2e-compress-playwright',
      tool_name: 'Bash',
      tool_input: { command: 'playwright test' },
    })
    expect(out.status).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { updatedInput?: { command?: string } }
    }
    expect(parsed.hookSpecificOutput?.updatedInput?.command).toBe(
      "token-goat compress -f playwright --timeout 7200 -c 'playwright test'",
    )
  })


})
