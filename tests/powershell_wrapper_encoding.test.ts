import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnTarget } from '../src/bash_runner.js'
import { powerShellCommandArgs } from '../src/shell.js'

// Provenance: FORMAT-DERIVED, the PowerShell prologue the installed Claude Code 2.x binary (npm @anthropic-ai/claude-code, bin/claude.exe, searched with grep for PSDefaultParameterValues on 2026-12-28) puts before each PowerShell command: `try { $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8' } catch {}` and, in FullLanguage mode, `try { $OutputEncoding = [System.Text.UTF8Encoding]::new() } catch {}`.
const HOST_PROLOGUE = "try { $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8' } catch {}; try { $OutputEncoding = [System.Text.UTF8Encoding]::new() } catch {}; "

const WIN_PS = `${process.env['SystemRoot'] ?? 'C:/Windows'}/System32/WindowsPowerShell/v1.0/powershell.exe`
const HAS_WIN_PS = process.platform === 'win32' && existsSync(WIN_PS)

const HAS_PWSH = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8', timeout: 120000 }).status === 0

// The native program is node: it exists on every runner and reports the bytes it received on stdin as hex, so the pipe encoding shows without a console code page in the way.
const NODE_HEX = String.raw`node -e "let b=[];process.stdin.on('data',d=>b.push(d));process.stdin.on('end',()=>console.log(Buffer.concat(b).toString('hex')))"`

function sessionDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'tg-psenc-'))
}

// Runs `command` through the wrapper and directly with the host prologue, each in a fresh folder, and returns the bytes of file `out` and the stdout and exit code of both.
function bothWays(ps: string, command: string): { wrapped: ReturnType<typeof spawnSync>; direct: ReturnType<typeof spawnSync>; wrappedFile: Buffer | null; directFile: Buffer | null } {
  const dirW = sessionDir()
  const dirD = sessionDir()
  try {
    const prev = process.env['TOKEN_GOAT_POWERSHELL']
    process.env['TOKEN_GOAT_POWERSHELL'] = ps
    let target
    try {
      target = spawnTarget(command, undefined, 'powershell')
    } finally {
      if (prev === undefined) delete process.env['TOKEN_GOAT_POWERSHELL']
      else process.env['TOKEN_GOAT_POWERSHELL'] = prev
    }
    const wrapped = spawnSync(target.file, target.args, { cwd: dirW, encoding: 'buffer', timeout: 120000, env: { ...process.env, ...target.cmdEnv } })
    const direct = spawnSync(ps, powerShellCommandArgs(HOST_PROLOGUE + command), { cwd: dirD, encoding: 'buffer', timeout: 120000 })
    const read = (d: string): Buffer | null => (existsSync(path.join(d, 'out.txt')) ? readFileSync(path.join(d, 'out.txt')) : null)
    return { wrapped, direct, wrappedFile: read(dirW), directFile: read(dirD) }
  } finally {
    rmSync(dirW, { recursive: true, force: true })
    rmSync(dirD, { recursive: true, force: true })
  }
}

const ROWS: Array<[string, string]> = [
  ['a redirect', "'h' + [char]0xE9 > out.txt"],
  ['an append after a redirect', "'h' + [char]0xE9 > out.txt; 'x' + [char]0xE9 >> out.txt"],
  ['non-ASCII text piped to a native program', `('h' + [char]0xE9) | ${NODE_HEX}`],
]

describe('the PowerShell wrapper writes files as the host would', () => {
  it.runIf(HAS_WIN_PS).each(ROWS)('Windows PowerShell 5.1: %s leaves the bytes of a host-prologue run', (_name, command) => {
    const r = bothWays(WIN_PS, command)
    expect(Buffer.from(r.wrapped.stdout as Buffer).toString('hex')).toBe(Buffer.from(r.direct.stdout as Buffer).toString('hex'))
    expect(r.wrapped.status).toBe(r.direct.status)
    expect(r.wrappedFile?.toString('hex')).toBe(r.directFile?.toString('hex'))
  })

  it.runIf(HAS_WIN_PS)('Windows PowerShell 5.1: a redirect writes a UTF-8 file with a byte order mark, as the host does', () => {
    const r = bothWays(WIN_PS, "'h' + [char]0xE9 > out.txt")
    expect(r.wrappedFile?.subarray(0, 3).toString('hex')).toBe('efbbbf')
  })

  it.runIf(HAS_WIN_PS)('Windows PowerShell 5.1: the prologue leaves the exit code, $LASTEXITCODE and a later assignment as they were', () => {
    const r = bothWays(WIN_PS, "node -e 'process.exit(3)'; Write-Output $LASTEXITCODE; $OutputEncoding = [System.Text.Encoding]::ASCII; Write-Output $OutputEncoding.WebName")
    expect(Buffer.from(r.wrapped.stdout as Buffer).toString('utf8').split(/\r?\n/).filter(Boolean)).toEqual(['3', 'us-ascii'])
    expect(r.wrapped.status).toBe(r.direct.status)
  })

  it.skipIf(!HAS_PWSH).each(ROWS)('PowerShell 7 or later: %s is unchanged', (_name, command) => {
    const r = bothWays('pwsh', command)
    expect(Buffer.from(r.wrapped.stdout as Buffer).toString('hex')).toBe(Buffer.from(r.direct.stdout as Buffer).toString('hex'))
    expect(r.wrappedFile?.toString('hex')).toBe(r.directFile?.toString('hex'))
  })
})
