import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted -- wrap homedir (delegating to the real implementation by default) so each test below can point `~` at an isolated temp dir instead of touching the real `~/.codex/` (mirrors the pattern in project_memory.test.ts / cli_context_stats.test.ts).
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import { parse, stringify } from 'smol-toml'

import {
  CodexConfigParseError,
  codexAgentsPath,
  codexConfigPath,
  codexHookCommandFor,
  codexHookScriptPath,
  computeCodexHookHash,
  installCodex,
  isCodexInstalled,
  uninstallCodex,
} from '../src/bridges/codex_install.js'
import { detectHarness } from '../src/bridges/registry.js'
import { parseGuardedCommand } from '../src/hook_guard.js'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'

interface CodexHookEntry {
  type: string
  command: string
}
interface CodexMatcherGroup {
  matcher?: string
  hooks?: CodexHookEntry[]
}
interface CodexConfigShape {
  hooks?: Record<string, CodexMatcherGroup[]>
  [key: string]: unknown
}

function readConfig(): CodexConfigShape {
  return parse(fs.readFileSync(codexConfigPath(), 'utf8')) as CodexConfigShape
}

function commandsFor(config: CodexConfigShape, event: string): string[] {
  return (config.hooks?.[event] ?? []).flatMap((g) => (g.hooks ?? []).map((h) => h.command))
}

let TMP: string

/** A path as the written command quotes it. The guarded command (hook_guard.ts) single-quotes each native word on every platform through quotePosixShellWord, and the PowerShell line does the same; double quotes are the unguarded hookCommandFor form, which this install no longer writes while the entry path is known (no path here holds a quote or a dollar sign). */
const quoted = (p: string): string => `'${p}'`

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-install-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(TMP)
})

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('a Windows-1252 Codex config is edited in its own encoding', () => {
  it('installs and uninstalls it without error, and restores its original bytes', () => {
    fs.mkdirSync(path.dirname(codexConfigPath()), { recursive: true })
    // HAND-DERIVED: a Windows-1252 config.toml whose comment holds e-acute as the single byte 0xE9, which is not valid UTF-8.
    const original = Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from(' settings\nmodel = "gpt"\n')])
    fs.writeFileSync(codexConfigPath(), original)

    expect(() => installCodex()).not.toThrow()
    expect(fs.readFileSync(codexConfigPath()).includes(Buffer.from([0xe9]))).toBe(true)

    uninstallCodex()
    expect(fs.readFileSync(codexConfigPath()).equals(original)).toBe(true)
  })
})

describe('codexHookCommandFor', () => {
  const realPlatform = process.platform

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  })

  it('writes the guarded PowerShell call on Windows (win32), keeping the hook exit code', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const cmd = codexHookCommandFor('C:\\path\\to\\shim.js', 'pre_compact')
    const parsed = parseGuardedCommand(cmd)
    expect(parsed?.kind).toBe('v1')
    if (parsed?.kind !== 'v1') return
    expect(parsed.shell).toBe('powershell')
    expect(parsed.native.slice(1, 3)).toEqual(['C:\\path\\to\\shim.js', 'pre_compact'])
    // HAND-DERIVED: what `powershell -Command` needs to exit with a deliberate block's own code (2).
    expect(cmd).toContain('(Get-Variable LASTEXITCODE -ValueOnly) -eq 2')
    expect(cmd).toContain('exit 2')
  })

  // Windows only: the real powershell.exe runs the command, as the host does, against a stub that exits 2.
  it.skipIf(process.platform !== 'win32')('the Windows command exits with a deliberate block status', () => {
    const stub = path.join(TMP, 'exit-two.js')
    fs.writeFileSync(stub, "process.stderr.write('blocked: stub\\n'); process.exit(2)\n")
    const cmd = codexHookCommandFor(stub, 'pre_compact', { sync: false })
    const parsed = parseGuardedCommand(cmd)
    expect(parsed?.kind === 'v1' ? parsed.shell : undefined, cmd).toBe('powershell')

    const argv = ['-NoProfile', '-NonInteractive', '-Command', cmd]
    const res = spawnSync('powershell.exe', argv, { encoding: 'utf8', timeout: 60_000, windowsHide: true })
    try {
      expect(res.error, 'the command did not end on its own').toBeUndefined()
      expect(res.status, `${res.stdout}${res.stderr}`).toBe(2)
    } finally {
      if (res.error !== undefined && res.pid !== undefined) {
        killIfCommandLine(res.pid, (commandLine) => commandLine.includes(stub), { tree: true })
      }
    }
  })

  it.skipIf(process.platform !== 'win32')('the Windows command treats a silent exit 2 as a broken shim', () => {
    const stub = path.join(TMP, 'exit-two-silent.js')
    fs.writeFileSync(stub, 'process.exit(2)\n')
    const cmd = codexHookCommandFor(stub, 'pre_compact', { sync: false })
    const argv = ['-NoProfile', '-NonInteractive', '-Command', cmd]
    const res = spawnSync('powershell.exe', argv, { encoding: 'utf8', timeout: 60_000, windowsHide: true })
    try {
      expect(res.error, 'the command did not end on its own').toBeUndefined()
      expect({ status: res.status, stderr: res.stderr }, res.stdout).toEqual({ status: 0, stderr: '' })
    } finally {
      if (res.error !== undefined && res.pid !== undefined) {
        killIfCommandLine(res.pid, (commandLine) => commandLine.includes(stub), { tree: true })
      }
    }
  })

  it('writes the guarded POSIX form on non-Windows (linux/darwin), never a bare "& " call', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    const cmd = codexHookCommandFor('/path/to/shim.js', 'pre_compact')
    expect(cmd.startsWith('& ')).toBe(false)
    const parsed = parseGuardedCommand(cmd)
    expect(parsed?.kind).toBe('v1')
    if (parsed?.kind !== 'v1') return
    expect(parsed.shell).toBe('sh')
    expect(parsed.native.slice(1, 3)).toEqual(['/path/to/shim.js', 'pre_compact'])
  })
})

describe('computeCodexHookHash', () => {
  it('computes the canonical sha256 hash matching Codex CLIs [hooks.state] format for matcher-scoped hooks', () => {
    const cmd = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\user\\.codex\\hooks\\token-goat-shim.js" pre_tool_use "C:\\Users\\user\\dist\\token-goat.mjs"'
    const hash = computeCodexHookHash('pre_tool_use', cmd, 'view_image|Bash|exec|shell|bash')
    expect(hash.startsWith('sha256:')).toBe(true)
    expect(hash).toHaveLength(71) // 'sha256:' (7) + 64 hex chars
  })

  it('computes the canonical sha256 hash matching Codex CLIs [hooks.state] format for global matcher-less hooks', () => {
    const cmd = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\user\\.codex\\hooks\\token-goat-shim.js" pre_compact "C:\\Users\\user\\dist\\token-goat.mjs"'
    const hash = computeCodexHookHash('pre_compact', cmd)
    expect(hash.startsWith('sha256:')).toBe(true)
    expect(hash).toHaveLength(71)
  })
})

describe('installCodex with a malformed pre-existing config.toml', () => {
  // CAPTURE: reproduces smol-toml's real parse of `[hooks]\nPreToolUse = "oops"` (verified directly against the smol-toml package this file already imports) -- a hand-edited or foreign-tool-written config.toml can hold a bare string under a key installCodex expects to be an array of hook-matcher tables.
  it('does not corrupt a hooks.<Event> field that holds a scalar string instead of an array into a garbled array of characters', () => {
    fs.mkdirSync(path.dirname(codexConfigPath()), { recursive: true })
    fs.writeFileSync(codexConfigPath(), '[hooks]\nPreToolUse = "oops"\n', 'utf8')

    installCodex()

    const config = readConfig()
    const preToolUse = config.hooks?.['PreToolUse']
    expect(Array.isArray(preToolUse)).toBe(true)
    // Every entry must be a real matcher-group object (has a `hooks` array); none may be a stray single character spread out of the original scalar string.
    for (const entry of preToolUse ?? []) {
      expect(typeof entry).toBe('object')
      expect(Array.isArray((entry as CodexMatcherGroup).hooks)).toBe(true)
    }
  })
})

describe('codex harness identity', () => {
  // Codex sets no per-session env var of its own, so without an injected identity detectHarness() reaches the codex branch only via CODEX_SESSION_ID/CODEX_SESSION (absent in 0.155.0) or a bare OPENAI_API_KEY. The failure that matters is not the miss but the mis-hit: TERM_PROGRAM and CLAUDE_CODE_VERSION are inherited from whatever shell launched codex, they are tested ahead of the codex branch, and a wrong answer there silently reroutes wire-format translation and the pre-compact channel decision. This asserts the ordering, not the string.
  it('resolves codex even when the launching shell handed down Claude Code env vars', () => {
    const saved = { ...process.env }
    try {
      process.env['TERM_PROGRAM'] = 'claude-code'
      process.env['CLAUDE_CODE_VERSION'] = '2.0.0'
      delete process.env['CODEX_SESSION_ID']
      delete process.env['CODEX_SESSION']
      expect(detectHarness()).toBe('claudecode')
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'codex'
      expect(detectHarness()).toBe('codex')
    } finally {
      process.env = saved
    }
  })

  it('injects that identity in the installed shim, since nothing else on the wire carries it', () => {
    const shim = fs.readFileSync(installCodex().hookScriptPath, 'utf8')
    expect(shim).toContain("process.env.TOKEN_GOAT_HARNESS_OVERRIDE = 'codex'")
  })
})

describe('installCodex', () => {
  it('writes the config.toml hooks block and the AGENTS.md delimited block on a fresh install', () => {
    const result = installCodex()
    expect(result.alreadyInstalled).toBe(false)
    expect(fs.existsSync(result.configPath)).toBe(true)
    expect(fs.existsSync(result.agentsPath)).toBe(true)
    expect(fs.existsSync(result.hookScriptPath)).toBe(true)

    const config = readConfig()
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const matchers = (config.hooks?.[event] ?? []).map((g) => g.matcher)
      expect(matchers).toContain('view_image|Bash|exec|shell|bash')
      expect(matchers).toContain('apply_patch')
      expect(matchers).toContain('web_search')
      // FORMAT-DERIVED: Codex's v1 wait_agent tool carries the subagent report back and its hook tool name is the flattened namespace plus name (codex-rs/core/src/tools/registry.rs:943-952, tools/mod.rs:47-59), so the same group names it beside the spawn_agent hook name of registry.rs:943-946.
      expect(matchers).toContain('spawn_agent|collaborationspawn_agent|multi_agent_v1wait_agent|collaborationwait_agent')
      for (const command of commandsFor(config, event)) {
        expect(command).toContain('token-goat-shim')
      }
    }

    const agents = fs.readFileSync(result.agentsPath, 'utf8')
    expect(agents).toContain('<!-- token-goat-codex-begin -->')
    expect(agents).toContain('<!-- token-goat-codex-end -->')
    expect(agents).toContain('Codex\'s native `exec`, `apply_patch`, and `view_image` tools')
    expect(agents).toContain('shell commands like `cat`/`type` run inside `exec`')
    expect(agents).toContain('never tool identifiers')

    // Verifies all token-goat hooks have trusted_hash set in [hooks.state]
    const state = (config.hooks?.['state'] as unknown as Record<string, { trusted_hash?: string }>) ?? {}
    expect(Object.keys(state).length).toBeGreaterThanOrEqual(9) // 3 PreToolUse + 3 PostToolUse + 3 global
    for (const [key, val] of Object.entries(state)) {
      expect(key.startsWith(result.configPath)).toBe(true)
      expect(val.trusted_hash?.startsWith('sha256:')).toBe(true)
    }

    expect(isCodexInstalled()).toBe(true)
  })

  // This replaces a test that checked the matcher against this same install's own AGENTS.md text, and passed for as long as the matcher was dead -- both strings come out of codex_install.ts, so it only ever proved the file agrees with itself. The names below are CAPTURE, codex-cli 0.155.0, 2026-09-22, read out of the hook payload the shim received: a shell command arrives as tool_name "Bash" and the patch tool as "apply_patch". Codex normalizes `exec` into Claude Code's vocabulary before matching but leaves `apply_patch` native, so the matcher list has to carry both spellings and neither can be inferred from the other.
  it('matches the tool names a real Codex hook payload carries', () => {
    const matchers = (installCodex(), readConfig()).hooks?.['PreToolUse']?.map((g) => g.matcher) ?? []
    for (const wireName of ['Bash', 'apply_patch']) {
      expect(matchers.some((m) => m !== undefined && new RegExp(`^(?:${m})$`).test(wireName)), wireName).toBe(true)
    }
  })

  // Regression coverage for the parity-matrix gap found via feature-queue #307's static capability audit: codex_install.ts wired PreToolUse/PostToolUse only, even though Codex's real hooks API (developers.openai.com/codex/hooks) also supports PreCompact/UserPromptSubmit/SubagentStop -- the same three events Claude Code (install.ts's HOOK_EVENT_MAP) and Grok (grok_install.ts) already wire to token-goat's real registered handlers.
  it('writes matcher-less PreCompact/UserPromptSubmit/Stop/SubagentStop hook entries on fresh install', () => {
    installCodex()
    const config = readConfig()
    for (const event of ['PreCompact', 'UserPromptSubmit', 'Stop', 'SubagentStop']) {
      const groups = config.hooks?.[event] ?? []
      // Fresh install: stripStaleGroupHooks finds nothing to strip, so installCodex pushes exactly one matcher-less group per global event.
      expect(groups.length).toBe(1)
      const commands = commandsFor(config, event)
      expect(commands.some((c) => c.includes('token-goat-shim'))).toBe(true)
      // No matcher: these are turn-scoped, not tool-scoped, events.
      for (const g of groups) {
        expect(g.matcher).toBeUndefined()
      }
    }
    // Correct internal event arg is baked into each command, single-quoted by the guarded form.
    expect(commandsFor(config, 'PreCompact').some((c) => c.includes(" 'pre_compact'"))).toBe(true)
    expect(commandsFor(config, 'UserPromptSubmit').some((c) => c.includes(" 'user_prompt_submit'"))).toBe(true)
    expect(commandsFor(config, 'SubagentStop').some((c) => c.includes(" 'subagent_stop'"))).toBe(true)
    expect(commandsFor(config, 'Stop').some((c) => c.includes(" 'stop'"))).toBe(true)
  })

  it('is idempotent (second call reports alreadyInstalled and does not duplicate entries)', () => {
    installCodex()
    const second = installCodex()
    expect(second.alreadyInstalled).toBe(true)

    const config = readConfig()
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const matchers = (config.hooks?.[event] ?? []).map((g) => g.matcher)
      expect(matchers.filter((m) => m === 'apply_patch')).toHaveLength(1)
      expect(matchers.filter((m) => m === 'web_search')).toHaveLength(1)
      expect(matchers.filter((m) => m === 'view_image|Bash|exec|shell|bash')).toHaveLength(1)
    }
    for (const event of ['PreCompact', 'UserPromptSubmit', 'Stop', 'SubagentStop']) {
      expect(commandsFor(config, event)).toHaveLength(1)
    }

    const agents = fs.readFileSync(codexAgentsPath(), 'utf8')
    expect(agents.split('<!-- token-goat-codex-begin -->')).toHaveLength(2)
  })

  it('preserves pre-existing unrelated config.toml hooks and top-level keys', () => {
    const p = codexConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      [
        'model = "gpt-5"',
        '',
        '[[hooks.PreToolUse]]',
        'matcher = "my-own-tool"',
        '',
        '[[hooks.PreToolUse.hooks]]',
        'type = "command"',
        'command = "my-own-hook.sh"',
        '',
      ].join('\n'),
    )

    installCodex()

    const config = readConfig()
    expect(config['model']).toBe('gpt-5')
    const preCommands = commandsFor(config, 'PreToolUse')
    expect(preCommands).toContain('my-own-hook.sh')
    expect(preCommands.some((c) => c.includes('token-goat-shim'))).toBe(true)
    const preMatchers = (config.hooks?.['PreToolUse'] ?? []).map((g) => g.matcher)
    expect(preMatchers).toContain('my-own-tool')
  })

  it('preserves pre-existing non-token-goat AGENTS.md content outside the delimiters', () => {
    const p = codexAgentsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, '# My project agents notes\n\nAlways run `npm test` before committing.\n')

    installCodex()

    const agents = fs.readFileSync(p, 'utf8')
    expect(agents).toContain('# My project agents notes')
    expect(agents).toContain('Always run `npm test` before committing.')
    expect(agents).toContain('<!-- token-goat-codex-begin -->')
  })

  it('throws on an existing config.toml with invalid TOML, and leaves the file byte-for-byte untouched', () => {
    const p = codexConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    // Deliberately unparseable: an unterminated array.
    const corrupt = 'model = "gpt-5"\nhooks = [\n'
    fs.writeFileSync(p, corrupt)

    expect(() => installCodex()).toThrow(CodexConfigParseError)
    expect(() => installCodex()).toThrow(/invalid TOML/)

    // installCodex must never reach the config.toml write when the file existed but failed to parse -- the corrupt-but-recoverable file must be left exactly as the user left it, not silently clobbered.
    expect(fs.readFileSync(p, 'utf8')).toBe(corrupt)
  })

  it('names the typo in one line and never prints the lines around it, which may hold a secret', () => {
    const p = codexConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    // HAND-DERIVED: a made-up key beside an unterminated array, which smol-toml quotes with the lines around it.
    fs.writeFileSync(p, 'api_key = "sk-FAKE-codex-secret-0001"\nhooks = [\napi_key2 = "sk-FAKE-codex-secret-0002"\n')
    let message = ''
    try { installCodex() } catch (e) { message = (e as Error).message }
    expect(message).toContain('invalid TOML')
    expect(message).not.toContain('sk-FAKE')
    expect(message).not.toContain('\n')
  })

  it('uses the absolute Node binary path (process.execPath) and bakes the running token-goat entry as a trailing arg, not a bare `node`, in every generated hook command', () => {
    installCodex()
    const config = readConfig()
    expect(process.argv[1]).toBeDefined()
    for (const event of ['PreToolUse', 'PostToolUse']) {
      for (const command of commandsFor(config, event)) {
        if (!command.includes('token-goat-shim')) continue
        expect(command).toContain(quoted(process.execPath))
        expect(command.startsWith('node ')).toBe(false)
        expect(command).toContain(quoted(process.argv[1]!))
      }
    }
  })

  it('writes a timestamped .bak of config.toml before an in-place edit', () => {
    const p = codexConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, 'model = "gpt-5"\n')

    installCodex()

    const dir = fs.readdirSync(path.dirname(p))
    const backups = dir.filter((f) => f.startsWith('config.toml.bak.'))
    // backupFile no-ops when the target doesn't exist yet, so exactly one call above actually produces a backup file.
    expect(backups.length).toBe(1)
    const backupContent = fs.readFileSync(path.join(path.dirname(p), backups[0] as string), 'utf8')
    expect(backupContent).toBe('model = "gpt-5"\n')
  })

  it('refreshes a stale baked entry path on re-install instead of skipping as already installed (regression: the idempotency check only tested for the token-goat-shim marker being present, never compared the actual command text against what hookCommandFor would currently produce, so a deleted-dev-checkout or node-version-switch entry path never got corrected)', () => {
    const p = codexConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    // A marker-shaped entry (contains "token-goat-shim") whose baked node/entry paths point at a checkout that no longer exists -- exactly what a real install call would never write today, but exactly what an old install left behind.
    const staleConfig = [
      '[[hooks.PreToolUse]]',
      'matcher = "view_image|Bash|exec|shell|bash"',
      '',
      '[[hooks.PreToolUse.hooks]]',
      'type = "command"',
      'command = "\\"C:/deleted-node/node.exe\\" \\"C:/deleted-checkout/hooks/token-goat-shim.js\\" pre_tool_use \\"C:/deleted-checkout/dist/token-goat.mjs\\""',
      '',
      '[[hooks.PreToolUse]]',
      'matcher = "apply_patch"',
      '',
      '[[hooks.PreToolUse.hooks]]',
      'type = "command"',
      'command = "\\"C:/deleted-node/node.exe\\" \\"C:/deleted-checkout/hooks/token-goat-shim.js\\" pre_tool_use \\"C:/deleted-checkout/dist/token-goat.mjs\\""',
      '',
      '[[hooks.PreToolUse]]',
      'matcher = "web_search"',
      '',
      '[[hooks.PreToolUse.hooks]]',
      'type = "command"',
      'command = "\\"C:/deleted-node/node.exe\\" \\"C:/deleted-checkout/hooks/token-goat-shim.js\\" pre_tool_use \\"C:/deleted-checkout/dist/token-goat.mjs\\""',
      '',
    ].join('\n')
    fs.writeFileSync(p, staleConfig)

    const result = installCodex()
    expect(result.alreadyInstalled).toBe(false)

    const config = readConfig()
    const preCommands = commandsFor(config, 'PreToolUse')
    // The stale entry must be gone entirely -- refreshed in place, not left as a dead duplicate.
    expect(preCommands.some((c) => c.includes('C:/deleted-checkout'))).toBe(false)
    for (const command of preCommands) {
      expect(command).toContain(quoted(process.execPath))
      expect(command).toContain(result.hookScriptPath)
    }
  })
})

describe('isCodexInstalled / uninstallCodex', () => {
  it('isCodexInstalled is false before install, true after', () => {
    expect(isCodexInstalled()).toBe(false)
    installCodex()
    expect(isCodexInstalled()).toBe(true)
  })

  it('isCodexInstalled is false when the global (matcher-less) events are missing even if the matcher-scoped ones are present', () => {
    installCodex()
    expect(isCodexInstalled()).toBe(true)

    const p = codexConfigPath()
    const config = readConfig()
    delete config.hooks?.['PreCompact']
    fs.writeFileSync(p, stringify(config as Record<string, unknown>))

    expect(isCodexInstalled()).toBe(false)
  })

  it('uninstallCodex removes the hooks, the AGENTS.md block, and the shim script; returns true', () => {
    const result = installCodex()
    expect(uninstallCodex()).toBe(true)
    expect(isCodexInstalled()).toBe(false)
    expect(fs.existsSync(result.hookScriptPath)).toBe(false)

    // Install created both files from nothing, so uninstall now removes them rather than leaving them empty.
    expect(fs.existsSync(codexConfigPath())).toBe(false)
    expect(fs.existsSync(result.agentsPath)).toBe(false)
  })

  it('uninstallCodex returns false when nothing is installed', () => {
    expect(uninstallCodex()).toBe(false)
  })

  it('uninstall leaves unrelated config.toml hooks and AGENTS.md content intact', () => {
    const configP = codexConfigPath()
    const agentsP = codexAgentsPath()
    fs.mkdirSync(path.dirname(configP), { recursive: true })
    fs.writeFileSync(
      configP,
      ['[[hooks.PreToolUse]]', 'matcher = "my-own-tool"', '', '[[hooks.PreToolUse.hooks]]', 'type = "command"', 'command = "my-own-hook.sh"', ''].join(
        '\n',
      ),
    )
    fs.writeFileSync(agentsP, '# Keep me\n')

    installCodex()
    uninstallCodex()

    const config = readConfig()
    const preCommands = commandsFor(config, 'PreToolUse')
    expect(preCommands).toContain('my-own-hook.sh')
    expect(preCommands.some((c) => c.includes('token-goat-shim'))).toBe(false)

    const agents = fs.readFileSync(agentsP, 'utf8')
    expect(agents).toContain('# Keep me')
    expect(agents).not.toContain('token-goat-codex-begin')
  })

  it('does not strip an unrelated hook whose command merely contains "token-goat-shim" as a substring inside a longer identifier (regression: isCodexTokenGoatCommand used an unanchored .includes() check, so a lookalike command name would be misidentified as ours and deleted on uninstall)', () => {
    const configP = codexConfigPath()
    fs.mkdirSync(path.dirname(configP), { recursive: true })
    fs.writeFileSync(
      configP,
      [
        '[[hooks.PreToolUse]]',
        'matcher = "my-own-tool"',
        '',
        '[[hooks.PreToolUse.hooks]]',
        'type = "command"',
        'command = "bash /opt/scripts/definitely-not-token-goat-shim-related.sh"',
        '',
      ].join('\n'),
    )

    installCodex()
    uninstallCodex()

    const config = readConfig()
    const preCommands = commandsFor(config, 'PreToolUse')
    expect(preCommands).toContain('bash /opt/scripts/definitely-not-token-goat-shim-related.sh')
  })

  // Regression: re-installing over a real pre-upgrade config left a dead 'view_image|Bash' group at array position 0 (CODEX_MATCHERS[0] changed to 'view_image|shell|bash' in a prior change, and to 'view_image|Bash|exec|shell|bash' after that; stripStaleGroupHooks only compares against the *current* matcher being installed, so the old-matcher group survives untouched and every later group's real array position shifts). The old matcher string and the '${configPath}:${eventArg}:${groupIndex}:${hookIndex}' state-key format below are FORMAT-DERIVED: read directly off codex_install.ts as of commit 2be706dd^ ('git show 2be706dd^:src/bridges/codex_install.ts'), not reconstructed from this version's own code, so the fixture does not agree with the fix by construction.
  it('migrates a real pre-upgrade config (old view_image|Bash group at position 0) so isCodexInstalled reports true and no dead group or orphaned state key survives', () => {
    const configP = codexConfigPath()
    const scriptPath = codexHookScriptPath()
    const preCmd = codexHookCommandFor(scriptPath, 'pre_tool_use')
    const postCmd = codexHookCommandFor(scriptPath, 'post_tool_use')
    const compactCmd = codexHookCommandFor(scriptPath, 'pre_compact')
    const promptCmd = codexHookCommandFor(scriptPath, 'user_prompt_submit')
    const subagentCmd = codexHookCommandFor(scriptPath, 'subagent_stop')

    // Old CODEX_MATCHERS order was ['view_image|Bash', 'apply_patch', 'web_search'], and the old install wrote groups in that order, so 'view_image|Bash' really did sit at real array position 0 on a machine that installed before the matcher string changed.
    const oldConfig = {
      hooks: {
        PreToolUse: [
          { matcher: 'view_image|Bash', hooks: [{ type: 'command', command: preCmd }] },
          { matcher: 'apply_patch', hooks: [{ type: 'command', command: preCmd }] },
          { matcher: 'web_search', hooks: [{ type: 'command', command: preCmd }] },
        ],
        PostToolUse: [
          { matcher: 'view_image|Bash', hooks: [{ type: 'command', command: postCmd }] },
          { matcher: 'apply_patch', hooks: [{ type: 'command', command: postCmd }] },
          { matcher: 'web_search', hooks: [{ type: 'command', command: postCmd }] },
        ],
        PreCompact: [{ hooks: [{ type: 'command', command: compactCmd }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: promptCmd }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: subagentCmd }] }],
        state: {
          [`${configP}:pre_tool_use:0:0`]: { trusted_hash: computeCodexHookHash('pre_tool_use', preCmd, 'view_image|Bash') },
          [`${configP}:pre_tool_use:1:0`]: { trusted_hash: computeCodexHookHash('pre_tool_use', preCmd, 'apply_patch') },
          [`${configP}:pre_tool_use:2:0`]: { trusted_hash: computeCodexHookHash('pre_tool_use', preCmd, 'web_search') },
          [`${configP}:post_tool_use:0:0`]: { trusted_hash: computeCodexHookHash('post_tool_use', postCmd, 'view_image|Bash') },
          [`${configP}:post_tool_use:1:0`]: { trusted_hash: computeCodexHookHash('post_tool_use', postCmd, 'apply_patch') },
          [`${configP}:post_tool_use:2:0`]: { trusted_hash: computeCodexHookHash('post_tool_use', postCmd, 'web_search') },
          [`${configP}:pre_compact:0:0`]: { trusted_hash: computeCodexHookHash('pre_compact', compactCmd) },
          [`${configP}:user_prompt_submit:0:0`]: { trusted_hash: computeCodexHookHash('user_prompt_submit', promptCmd) },
          [`${configP}:subagent_stop:0:0`]: { trusted_hash: computeCodexHookHash('subagent_stop', subagentCmd) },
        },
      },
    }
    fs.mkdirSync(path.dirname(configP), { recursive: true })
    fs.writeFileSync(configP, stringify(oldConfig as unknown as Record<string, unknown>))

    installCodex()

    const config = readConfig()
    const preGroups = config.hooks?.['PreToolUse'] ?? []
    // The dead old-matcher group must not survive as a distinct group carrying token-goat's command; only the three current CODEX_MATCHERS matchers remain.
    expect(preGroups.map((g) => g.matcher).filter((m): m is string => m !== undefined)).toEqual(
      expect.arrayContaining(['view_image|Bash|exec|shell|bash', 'apply_patch', 'web_search']),
    )
    expect(preGroups.some((g) => g.matcher === 'view_image|Bash')).toBe(false)

    // No orphaned state key survives holding the old, dead matcher's hash.
    const state = (config.hooks?.['state'] as unknown as Record<string, { trusted_hash?: string }>) ?? {}
    const oldHash = computeCodexHookHash('pre_tool_use', preCmd, 'view_image|Bash')
    expect(Object.values(state).some((v) => v.trusted_hash === oldHash)).toBe(false)

    expect(isCodexInstalled()).toBe(true)
  })

  it('a config holding the older spawn/wait matcher is reported not installed, and the normal install replaces that group', () => {
    installCodex()
    const configP = codexConfigPath()
    const oldMatcher = 'spawn_agent|multi_agent_v1wait_agent'
    const current = 'spawn_agent|collaborationspawn_agent|multi_agent_v1wait_agent|collaborationwait_agent'
    const text = fs.readFileSync(configP, 'utf8')
    expect(text, 'the install did not write the current matcher').toContain(current)
    fs.writeFileSync(configP, text.replaceAll(current, oldMatcher))
    expect(isCodexInstalled(), 'an older matcher was not reported as outdated').toBe(false)
    installCodex()
    const matchers = (readConfig().hooks?.['PreToolUse'] ?? []).map((g) => g.matcher)
    expect(matchers).toContain(current)
    expect(matchers).not.toContain(oldMatcher)
    expect(isCodexInstalled()).toBe(true)
  })

  // Regression: a token-goat entry for a global (matcher-less) event that sits inside a group carrying a `matcher` key was written and trusted by installCodex (both write sides scan every group blind to `matcher`) but invisible to isCodexInstalled, which demanded a matcher-less group, so it reported not installed forever and install never repaired it. The fixture shape is HAND-DERIVED: a `matcher` key on a `[[hooks.PreCompact]]` group, which Codex CLI's hooks TOML schema allows on any hooks group, constructed here independently of token-goat's own scan code. The assertion is a round trip between the two sides rather than a comparison against any value read off the implementation.
  it('isCodexInstalled reports true for a global-event entry that install accepted inside a group carrying a matcher', () => {
    const configP = codexConfigPath()
    const compactCmd = codexHookCommandFor(codexHookScriptPath(), 'pre_compact')

    fs.mkdirSync(path.dirname(configP), { recursive: true })
    fs.writeFileSync(
      configP,
      stringify({
        hooks: { PreCompact: [{ matcher: 'some-hand-edited-matcher', hooks: [{ type: 'command', command: compactCmd }] }] },
      } as unknown as Record<string, unknown>),
    )

    installCodex()

    const config = readConfig()
    const compactGroups = config.hooks?.['PreCompact'] ?? []
    // Install treated the matcher-carrying group as already holding our entry, so it appended no second group: the read side has to agree with that or nothing ever repairs the config.
    expect(compactGroups).toHaveLength(1)
    expect(isCodexInstalled()).toBe(true)
  })

  // Regression: the stale-matcher migration recorded each stripped entry's state key from the live array index while the same loop spliced groups out of that array, so with two fully stripped stale groups the second one's key was recorded one slot short and its trust hash survived as an orphan. The two stale groups sit after the current ones so the later write loop cannot mask the orphan by overwriting that key. The `${configPath}:${eventArg}:${groupIndex}:${hookIndex}` state-key format is FORMAT-DERIVED, read off 'git show 2be706dd^:src/bridges/codex_install.ts' (same source as the migration test above); the hashes come from computeCodexHookHash, matching the sibling fixture at the top of this describe block.
  it('purges the state key of every stale-matcher group it strips, including ones after the first removal shifted the array', () => {
    const configP = codexConfigPath()
    const scriptPath = codexHookScriptPath()
    const preCmd = codexHookCommandFor(scriptPath, 'pre_tool_use')
    const staleHashA = computeCodexHookHash('pre_tool_use', preCmd, 'retired-matcher-a')
    const staleHashB = computeCodexHookHash('pre_tool_use', preCmd, 'retired-matcher-b')

    const oldConfig = {
      hooks: {
        PreToolUse: [
          { matcher: 'view_image|Bash|exec|shell|bash', hooks: [{ type: 'command', command: preCmd }] },
          { matcher: 'apply_patch', hooks: [{ type: 'command', command: preCmd }] },
          { matcher: 'web_search', hooks: [{ type: 'command', command: preCmd }] },
          { matcher: 'retired-matcher-a', hooks: [{ type: 'command', command: preCmd }] },
          { matcher: 'retired-matcher-b', hooks: [{ type: 'command', command: preCmd }] },
        ],
        state: {
          [`${configP}:pre_tool_use:3:0`]: { trusted_hash: staleHashA },
          [`${configP}:pre_tool_use:4:0`]: { trusted_hash: staleHashB },
        },
      },
    }
    fs.mkdirSync(path.dirname(configP), { recursive: true })
    fs.writeFileSync(configP, stringify(oldConfig as unknown as Record<string, unknown>))

    installCodex()

    const config = readConfig()
    expect((config.hooks?.['PreToolUse'] ?? []).some((g) => g.matcher === 'retired-matcher-b')).toBe(false)
    const state = (config.hooks?.['state'] as unknown as Record<string, { trusted_hash?: string }>) ?? {}
    expect(Object.values(state).some((v) => v.trusted_hash === staleHashA)).toBe(false)
    expect(Object.values(state).some((v) => v.trusted_hash === staleHashB)).toBe(false)
  })
})
