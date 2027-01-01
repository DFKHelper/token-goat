import { describe, it, expect } from 'vitest'
import { resolvePowerShell, canRunPowerShell } from '../src/shell.js'
import { spawnSync } from 'node:child_process'
import { run, spawnTarget } from '../src/bash_runner.js'
import { stripAnsiEscapes } from '../src/render/ansi.js'
import { spawnCaptured } from './helpers/spawn_captured.js'
import { withPrivateCache } from './helpers/pwsh_private_cache.js'
import { directRuntimeCrash, runPastRuntimeCrash, wrappedRuntimeCrash } from './helpers/pwsh_runtime_crash.js'

// Names a native (NTSTATUS-style) exit code in an assertion message so that a crash of the PowerShell child, such as an access violation, is diagnosable from the failure alone. Node reports a 32-bit status as a negative number on Windows; normalise before formatting.
const NATIVE_EXIT_NAMES: Record<number, string> = {
  0xc0000005: 'STATUS_ACCESS_VIOLATION',
  0xc0000374: 'STATUS_HEAP_CORRUPTION',
  0xc000013a: 'STATUS_CONTROL_C_EXIT',
}
function nativeExitNote(code: number | null): string {
  if (code === null) return 'no exit code (terminated by a signal)'
  const unsigned = code < 0 ? code + 4294967296 : code
  if (unsigned < 0xc0000000 || unsigned > 0xffffffff) return `exit code ${code}`
  const name = NATIVE_EXIT_NAMES[unsigned]
  return `native exit code 0x${unsigned.toString(16).toUpperCase().padStart(8, '0')}${name ? ` (${name})` : ''}`
}

// The assertion message for a run whose child output was captured: the exit code named by nativeExitNote, plus everything the child printed with colour codes removed, so a wrong exit code carries the child's text instead of a bare number. The compressor folds the child's stderr into the stdout text it delivers, so `out` holds both streams and `err` only the runner's own notices.
function childReport(code: number | null, seen: { out: string; err: string }): string {
  return `${nativeExitNote(code)}; child stdout+stderr=${JSON.stringify(stripAnsiEscapes(seen.out))}; runner notices=${JSON.stringify(stripAnsiEscapes(seen.err))}`
}

// The assertion message for a direct pwsh run: the exit code, the signal that ended it and everything it printed, so a pwsh that aborted on its own (a signal, or exit 134 on macOS) names itself in the failure instead of leaving a bare null; a wrong code from the wrapper is never excused by it.
function directReport(r: { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }): string {
  return `${nativeExitNote(r.status)}; signal=${r.signal ?? 'none'}; pwsh stdout=${JSON.stringify(stripAnsiEscapes(r.stdout))}; pwsh stderr=${JSON.stringify(stripAnsiEscapes(r.stderr))}`
}

// Provenance: CAPTURE, exit code and trimmed stdout lines of a direct `pwsh -NoProfile -NonInteractive -Command <cmd>` (PowerShell 7.6.4) and `powershell.exe -NoProfile -NonInteractive -Command <cmd>` (Windows PowerShell 5.1), each invoked through pwsh's call operator on Windows 11, 2026-10-02, the two agreeing on every row: a break or continue label that converts to an empty string ($null, '', "", @()) acts as no label at all and stops only the innermost loop, while 0, $false and ' ' are labels no loop declares and leave the whole script.
const EMPTY_LABEL_CASES: Array<[string, number, string[]]> = [
  ['$x = $null; foreach ($i in 1,2) { Write-Output $i; break $x }; Write-Output after', 0, ['1', 'after']],
  ["$x = ''; foreach ($i in 1,2) { Write-Output $i; break $x }; Write-Output after", 0, ['1', 'after']],
  ['foreach ($i in 1,2) { Write-Output $i; break "" }; Write-Output after', 0, ['1', 'after']],
  ["foreach ($i in 1,2) { Write-Output $i; break '' }; Write-Output after", 0, ['1', 'after']],
  ['foreach ($i in 1,2) { Write-Output $i; break @() }; Write-Output after', 0, ['1', 'after']],
  ['$x = $null; foreach ($i in 1,2) { Write-Output $i; continue $x }; Write-Output after', 0, ['1', '2', 'after']],
  ['$x = 0; foreach ($i in 1,2) { Write-Output $i; break $x }; Write-Output after', 0, ['1']],
  ['$x = $false; foreach ($i in 1,2) { Write-Output $i; break $x }; Write-Output after', 0, ['1']],
  ["$x = ' '; foreach ($i in 1,2) { Write-Output $i; break $x }; Write-Output after", 0, ['1']],
  ['$x = $null; Get-Item ./nope; break $x', 1, []],
  ['Get-Item ./nope; break ""', 1, []],
]

// Provenance: CAPTURE, as above, PowerShell 7.6.4 and Windows PowerShell 5.1 on Windows 11, 2026-10-02, the two agreeing on every row: when a break or continue with a computed label (empty, or one a loop declares) is the last thing a loop runs, the exit follows the `$?` of the statement before it, so a failure there exits 1 even though evaluating the label itself succeeds.
const COMPUTED_LABEL_LAST_CASES: Array<[string, number, string[]]> = [
  ['foreach ($i in 1,2) { Write-Output $i; Get-Item ./nope; break $null }', 1, ['1']],
  ["$l = ''; foreach ($i in 1,2) { Write-Output $i; Get-Item ./nope; break $l }", 1, ['1']],
  ['foreach ($i in 1,2) { Write-Output $i; Get-Item ./nope; continue $null }', 1, ['1', '2']],
  ["foreach ($i in 1) { Write-Output $i; node -e 'process.exit(3)'; break $null }", 1, ['1']],
  ["$l = 'L'; :L foreach ($i in 1,2) { Write-Output $i; Get-Item ./nope; break $l }", 1, ['1']],
  ['foreach ($i in 1) { Get-Item ./nope; Write-Output ok; break $null }', 0, ['ok']],
  ["$l = 'L'; :L foreach ($i in 1,2) { Write-Output $i; break $l }", 0, ['1']],
]

describe('PowerShell runner integration and resolution', () => {
  it('resolves PowerShell binary based on platform or environment override', () => {
    const customPs = 'C:\\Custom\\pwsh.exe'
    const resolved = resolvePowerShell({ TOKEN_GOAT_POWERSHELL: customPs }, (p) => p === customPs)
    expect(resolved).toBe(customPs)
  })

  it('canRunPowerShell checks binary accessibility', () => {
    expect(canRunPowerShell()).toBe(true)
  })

  it('runs command under PowerShell preserving backslashes and cmdlets', async () => {
    let captured = ''
    const exitCode = await withPrivateCache((env) => run('Write-Output "Test-TokenGoat: .\\path\\to\\file.ps1"', {
      filterName: 'powershell',
      shellType: 'pwsh',
      env,
      writeStdout: (s) => {
        captured += s
      },
    }))

    expect(exitCode, nativeExitNote(exitCode)).toBe(0)
    expect(captured).toContain('Test-TokenGoat: .\\path\\to\\file.ps1')
  })

  // `quietSuccess` sends the run through the capturing path, where the child's output is read and not inherited, so a wrong exit code arrives with the child's own stdout and stderr in the failure message.
  it('propagates non-zero exit codes from PowerShell execution', async () => {
    const seen = { out: '', err: '' }
    const exitCode = await withPrivateCache((env) => run('exit 37', {
      shellType: 'pwsh',
      quietSuccess: true,
      env,
      writeStdout: (s) => { seen.out += s },
      writeStderr: (s) => { seen.err += s },
    }))

    expect(exitCode, childReport(exitCode, seen)).toBe(37)
  })

  // The same command through the path that hands the child the parent's own stdout and stderr (no filter, no cap), the path the shipping CLI takes for a bare command; the child's stderr then goes to this process's stderr and is not recoverable here.
  it('propagates non-zero exit codes through the inherited-output path', async () => {
    const exitCode = await withPrivateCache((env) => run('exit 37', { shellType: 'pwsh', env }))

    expect(exitCode, `${nativeExitNote(exitCode)}; the child's stderr was inherited, so it is in this run's stderr`).toBe(37)
  })

  it('clears TG_CMD before executing user script to prevent leakage to child processes', async () => {
    let captured = ''
    const exitCode = await withPrivateCache((env) => run('Write-Output "TG_CMD_VAL:[$env:TG_CMD]"', {
      filterName: 'powershell',
      shellType: 'pwsh',
      env,
      writeStdout: (s) => {
        captured += s
      },
    }))

    expect(exitCode, nativeExitNote(exitCode)).toBe(0)
    expect(captured).toContain('TG_CMD_VAL:[]')
  })

  it('executes multi-statement pipeline and native commands via scriptblock invocation', async () => {
    let captured = ''
    const exitCode = await withPrivateCache((env) => run('Write-Output "Part1"; python -c "print(\'Part2\')"; Write-Output "Part3"', {
      filterName: 'powershell',
      shellType: 'pwsh',
      env,
      writeStdout: (s) => {
        captured += s
      },
    }))

    expect(exitCode, nativeExitNote(exitCode)).toBe(0)
    expect(captured).toContain('Part1')
    expect(captured).toContain('Part2')
    expect(captured).toContain('Part3')
  })

  // Provenance: CAPTURE, exit codes of a direct `pwsh -NoProfile -NonInteractive -Command <cmd>` spawned from node, PowerShell 7.6.4 on Windows 11, 2026-10-02. A trailing failed native command exits 1, not its own code, and a top-level `return` keeps the `$?` of the statement before it. `node -e` is the native command because it exists on every CI runner, where `cmd` does not.
  it.concurrent.each([
    ['Get-Item ./nonexistent-xyz-123', 1],
    ['Write-Output ok', 0],
    ["node -e 'process.exit(3)'", 1],
    ["node -e 'process.exit(3)'; Write-Output ok", 0],
    ["node -e 'process.exit(3)'; node -e 'process.exit(0)'", 0],
    ["node -e 'process.exit(3)'; Get-Item ./nonexistent-xyz-123", 1],
    ['Write-Output hi; return', 0],
    ["node -e 'process.exit(3)'; return", 1],
    ['if ($true) { return }; Write-Output unreached', 0],
    ['throw "boom"', 1],
    ["using namespace System.Text\n[StringBuilder]::new().Append('x').ToString()", 0],
    ["using namespace System.Text\nnode -e 'process.exit(3)'", 1],
    ['Write-Output (', 1],
  ])('wrapped exit code matches direct pwsh for %s', async (cmd, expected) => {
    let seen = { out: '', err: '' }
    // The wrapped side is run again only when its own captured output shows the runtime abort (see pwsh_runtime_crash.ts).
    const exitCode = await runPastRuntimeCrash(async () => {
      seen = { out: '', err: '' }
      return withPrivateCache((env) => run(cmd, { shellType: 'pwsh', env, writeStdout: (s) => { seen.out += s }, writeStderr: (s) => { seen.err += s } }))
    }, (code) => wrappedRuntimeCrash(code, seen.out))
    expect(exitCode, childReport(exitCode, seen)).toBe(expected)
  })

  // Provenance: CAPTURE, exit code and trimmed stdout lines of a direct `pwsh -NoProfile -NonInteractive -Command <cmd>` spawned from node, PowerShell 7.6.4 on Windows 11, 2026-10-02. A statement-terminating error (unknown command, .NET exception, divide by zero) does not stop the script, `return X` and a top-level break keep the `$?` of the statement before them, a finally that runs last decides the exit, a break whose label nothing catches still exits 1 whether the label is quoted, dotted or computed, a label a loop declares still reaches that loop, a named begin, process or end block reports the `$?` of its own last statement with an empty block passing its predecessor's on, a clean block's failure decides the exit while its output never reaches stdout, and a user variable named like the wrapper's own does not change the result.
  it.concurrent.each([
    ['nonexistentcmd-xyz; Write-Output after', 0, ['after']],
    ["[int]::Parse('x'); Write-Output after", 0, ['after']],
    ['$x = 1/0; Write-Output after', 0, ['after']],
    ['Write-Output a; nonexistentcmd-xyz', 1, ['a']],
    ['using namespace System.Text\nWrite-Output a; return', 0, ['a']],
    ['using namespace System.Text\nGet-Item ./nope; return', 1, []],
    ['Get-Item ./nope; return 5', 1, ['5']],
    ['Get-Item ./nope; return $false', 1, ['False']],
    ['Write-Output a; return Get-Item ./nope', 1, ['a']],
    ['begin { Write-Output b } end { Get-Item ./nope }', 1, ['b']],
    ['try { Get-Item ./nope; return 5 } finally { Write-Output f }', 0, ['5', 'f']],
    ['try { Write-Output a; return } finally { Get-Item ./nope }', 1, ['a']],
    ['Write-Output a; break; Write-Output b', 0, ['a']],
    ['Get-Item ./nope; break', 1, []],
    ['Get-Item ./nope; break nolabel', 1, []],
    [':l foreach ($i in 1) { Get-Item ./nope; break l }; Write-Output after', 0, ['after']],
    ['function f { Get-Item ./nope; break }; f; Write-Output after', 0, []],
    ['$global:TgOk = $false; Write-Output x', 0, ['x']],
    ['begin { Get-Item ./nope }', 1, []],
    ['process { Get-Item ./nope }', 1, []],
    ['begin { Write-Output b } process { Get-Item ./nope }', 1, ['b']],
    ['process { Get-Item ./nope } end { }', 1, []],
    ['begin { Get-Item ./nope } end { Write-Output e }', 0, ['e']],
    ['end { Write-Output e } clean { Get-Item ./nope }', 1, ['e']],
    ['end { Get-Item ./nope } clean { Write-Output c }', 0, []],
    ["Get-Item ./nope; break 'quoted-label'", 1, []],
    ['Get-Item ./nope; break a.b', 1, []],
    ["$x = 'lbl'; Get-Item ./nope; break $x", 1, []],
    [":l foreach ($i in 1,2) { $x = 'l'; Write-Output $i; break $x }; Write-Output after", 0, ['1', 'after']],
    [':outer foreach ($i in 1,2) { foreach ($j in 3,4) { Write-Output $j; continue outer } }; Write-Output done', 0, ['3', '3', 'done']],
    ...EMPTY_LABEL_CASES,
    ...COMPUTED_LABEL_LAST_CASES,
    ['Write-Output "unterminated', 1, []],
  ])('wrapped exit code and output match direct pwsh for %s', async (cmd, expected, lines) => {
    const target = spawnTarget(cmd, undefined, 'pwsh')
    let seen = { out: '', err: '' }
    // Each side is run again only when its own captured output shows the runtime abort (see pwsh_runtime_crash.ts); the wrapped side's evidence is its captured text.
    const [r, runCode] = await Promise.all([
      runPastRuntimeCrash(() => withPrivateCache((env) => spawnCaptured(target.file, target.args, { ...env, ...target.cmdEnv })), directRuntimeCrash),
      runPastRuntimeCrash(async () => {
        seen = { out: '', err: '' }
        return withPrivateCache((env) => run(cmd, { filterName: 'powershell', shellType: 'pwsh', env, writeStdout: (s) => { seen.out += s }, writeStderr: (s) => { seen.err += s } }))
      }, (code) => wrappedRuntimeCrash(code, seen.out)),
    ])
    expect(r.status, directReport(r)).toBe(expected)
    expect(r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)).toEqual(lines)
    expect(runCode, childReport(runCode, seen)).toBe(expected)
  })

  // Provenance: CAPTURE, exit code and trimmed stdout lines of a direct `powershell.exe -NoProfile -NonInteractive -Command <cmd>` spawned from node, Windows PowerShell 5.1 on Windows 11, 2026-10-02. Windows PowerShell 5.1 is what resolvePowerShell falls back to when pwsh is absent, and under -Command it never runs a process block, where pwsh 7 runs it once, so the wrapper must skip it there too or a process block's side effects and failure would happen that a direct run never has.
  it.runIf(process.platform === 'win32').each([
    ['process { Get-Item ./nope }', 0, []],
    ['process { Write-Output p } end { }', 0, []],
    ['begin { Write-Output b } process { Get-Item ./nope }', 0, ['b']],
    ['begin { Get-Item ./nope }', 1, []],
    ["Get-Item ./nope; break 'quoted-label'", 1, []],
    ["$x = 'lbl'; Get-Item ./nope; break $x", 1, []],
    ...EMPTY_LABEL_CASES,
    ...COMPUTED_LABEL_LAST_CASES,
  ])('wrapped exit code and output match direct Windows PowerShell 5.1 for %s', (cmd, expected, lines) => {
    const prev = process.env['TOKEN_GOAT_POWERSHELL']
    process.env['TOKEN_GOAT_POWERSHELL'] = `${process.env['SystemRoot'] ?? 'C:/Windows'}/System32/WindowsPowerShell/v1.0/powershell.exe`
    try {
      const target = spawnTarget(cmd, undefined, 'powershell')
      expect(target.file).toMatch(/powershell\.exe$/i)
      const r = spawnSync(target.file, target.args, { encoding: 'utf8', env: { ...process.env, ...target.cmdEnv } })
      expect(r.status, nativeExitNote(r.status)).toBe(expected)
      expect(r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)).toEqual(lines)
    } finally {
      if (prev === undefined) delete process.env['TOKEN_GOAT_POWERSHELL']
      else process.env['TOKEN_GOAT_POWERSHELL'] = prev
    }
  })

  // Provenance: CAPTURE, PowerShell 7.6.4 on Windows 11, 2026-10-02: a direct `pwsh -NoProfile -NonInteractive -Command 'Write-Output "unterminated'` spawned from node exits 1 with empty stdout and stderr, and the previous wrapper printed `MethodInvocationException: Exception calling "Create"`, which names neither the cause nor the line.
  it('reports a parse error as a ParserError quoting the user line', async () => {
    const target = spawnTarget('Write-Output "unterminated', undefined, 'pwsh')
    const r = await runPastRuntimeCrash(() => withPrivateCache((env) => spawnCaptured(target.file, target.args, { ...env, ...target.cmdEnv })), directRuntimeCrash)
    const stderr = stripAnsiEscapes(r.stderr)
    expect(r.status, directReport(r)).toBe(1)
    expect(stderr).toContain('ParserError')
    expect(stderr).toContain('Write-Output "unterminated')
    expect(stderr).not.toContain('Exception calling')
  })

  it('stops at a top-level return and still prints what ran before it', async () => {
    let captured = ''
    let notices = ''
    const exitCode = await withPrivateCache((env) => run('Write-Output before; if ($true) { return }; Write-Output after', { filterName: 'powershell', shellType: 'pwsh', env, writeStdout: (s) => { captured += s }, writeStderr: (s) => { notices += s } }))
    expect(exitCode, childReport(exitCode, { out: captured, err: notices })).toBe(0)
    expect(captured).toContain('before')
    expect(captured).not.toContain('after')
  })
})
