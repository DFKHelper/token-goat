import { describe, expect, it } from 'vitest'
import type * as fs from 'node:fs'
import * as path from 'node:path'

import { isPowerShellExecutable, resolvePowerShell } from '../src/shell.js'

// Provenance: CAPTURE, on Windows 11 with the Store copy of PowerShell 7 installed, 2026-12-28: `fs.statSync` on the `pwsh.exe` under `Microsoft/WindowsApps` in the local app data folder throws EACCES while `fs.lstatSync` answers with a reparse point of size 85 that is not a directory. The fake file system below models exactly that answer; entries are keyed by path.
type Entry = { kind: 'file' } | { kind: 'dir' } | { kind: 'alias'; code: string } | { kind: 'unreadable'; code: string }
function fakeFs(entries: Record<string, Entry>): Pick<typeof fs, 'statSync' | 'lstatSync'> {
  const find = (p: string): Entry | undefined => entries[p]
  const missing = (): never => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  }
  const stat = (p: string, follow: boolean): unknown => {
    const e = find(p)
    if (!e) return missing()
    if (e.kind === 'file') return { isFile: () => true, isDirectory: () => false }
    if (e.kind === 'dir') return { isFile: () => false, isDirectory: () => true }
    if (follow) throw Object.assign(new Error(e.code), { code: e.code })
    return { isFile: () => false, isDirectory: () => false }
  }
  return {
    statSync: ((p: string) => stat(p, true)) as unknown as typeof fs.statSync,
    lstatSync: ((p: string) => stat(p, false)) as unknown as typeof fs.lstatSync,
  }
}

const APPS = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps'
const PKG = `${APPS}\\Microsoft.PowerShell_8wekyb3d8bbwe`
const REAL = 'C:\\Program Files\\PowerShell\\7'
const SYS = 'C:\\Windows'
const sysPs = `${SYS}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`

describe.skipIf(process.platform !== 'win32')('resolvePowerShell and the Store app-execution alias', () => {
  const env = (...dirs: string[]): NodeJS.ProcessEnv => ({ PATH: dirs.join(path.delimiter), SystemRoot: SYS })

  it('resolves a search path that holds only the alias folder to the alias', () => {
    const files = fakeFs({ [`${APPS}\\pwsh.exe`]: { kind: 'alias', code: 'EACCES' }, [sysPs]: { kind: 'file' } })
    expect(resolvePowerShell(env(APPS), undefined, files)).toBe(`${APPS}\\pwsh.exe`)
  })

  it('resolves the alias in a package folder under WindowsApps, and when stat fails with UNKNOWN', () => {
    const files = fakeFs({ [`${PKG}\\pwsh.exe`]: { kind: 'alias', code: 'UNKNOWN' }, [sysPs]: { kind: 'file' } })
    expect(resolvePowerShell(env(PKG), undefined, files)).toBe(`${PKG}\\pwsh.exe`)
  })

  it('lets a real pwsh.exe earlier on the path win over the alias', () => {
    const files = fakeFs({ [`${REAL}\\pwsh.exe`]: { kind: 'file' }, [`${APPS}\\pwsh.exe`]: { kind: 'alias', code: 'EACCES' } })
    expect(resolvePowerShell(env(REAL, APPS), undefined, files)).toBe(`${REAL}\\pwsh.exe`)
  })

  it('still refuses a folder named pwsh.exe, an unreadable file elsewhere, and a missing file', () => {
    const files = fakeFs({
      [`${APPS}\\pwsh.exe`]: { kind: 'dir' },
      [`${REAL}\\pwsh.exe`]: { kind: 'unreadable', code: 'EACCES' },
      [sysPs]: { kind: 'file' },
    })
    expect(resolvePowerShell(env(APPS, REAL, 'C:\\nowhere'), undefined, files)).toBe(sysPs)
  })

  it('does not take the zero-size alias of another program, or an alias outside WindowsApps', () => {
    const files = fakeFs({
      [`${APPS}\\python.exe`]: { kind: 'alias', code: 'EACCES' },
      [`${REAL}\\pwsh.exe`]: { kind: 'alias', code: 'EACCES' },
    })
    expect(isPowerShellExecutable(`${APPS}\\python.exe`, files)).toBe(false)
    expect(isPowerShellExecutable(`${REAL}\\pwsh.exe`, files)).toBe(false)
  })

  it('refuses a missing entry in the alias folder (ENOENT is no alias)', () => {
    const files = fakeFs({})
    expect(isPowerShellExecutable(`${APPS}\\pwsh.exe`, files)).toBe(false)
  })
})
