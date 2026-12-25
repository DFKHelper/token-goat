/** Provenance: batch lines FORMAT-DERIVED from `chcp /?` and `set /?`; the German "Aktive Codepage: 850." is HAND-DERIVED. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { batchShimBody } from '../src/process_util.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

// The shim ends with exit /b, so a wrapper calls it and reads the exit code and the console page after it returns.
function runShim(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-batch-shim-'))
  dirs.push(dir)
  const shim = path.join(dir, 'shim.cmd')
  fs.writeFileSync(shim, body)
  const wrapper = path.join(dir, 'wrap.cmd')
  fs.writeFileSync(wrapper, `@call "${shim}"\r\n@echo RC=%ERRORLEVEL%\r\n@chcp\r\n`)
  return spawnSync('cmd.exe', ['/d', '/c', wrapper], { encoding: 'utf8', timeout: 20000 }).stdout
}

describe('batchShimBody', () => {
  it('keeps an ASCII command as the bare line plus the exit line', () => {
    expect(batchShimBody('@"C:\\node\\node.exe" hook %1 --harness antigravity', 'propagate'))
      .toBe('@"C:\\node\\node.exe" hook %1 --harness antigravity\r\n@exit /b %ERRORLEVEL%\r\n')
  })

  it('keeps an ASCII command with no exit line when none is asked for', () => {
    expect(batchShimBody('"C:\\node\\node.exe" "C:\\cli.mjs" mcp-serve', 'none'))
      .toBe('"C:\\node\\node.exe" "C:\\cli.mjs" mcp-serve\r\n')
  })

  it('switches the console to UTF-8 around a command with a non-ASCII letter and keeps the exit code', () => {
    const body = batchShimBody('"C:\\Users\\Zoë\\node.exe" mcp-serve', 'none')
    expect(body.startsWith('@for /f "tokens=2 delims=:." %%c in (\'chcp\') do @set /a "TG_CP=%%c"\r\n@chcp 65001 >nul\r\n')).toBe(true)
    expect(body).toContain('"C:\\Users\\Zoë\\node.exe" mcp-serve\r\n@set "TG_RC=%ERRORLEVEL%"\r\n@chcp %TG_CP% >nul\r\n')
    expect(body.endsWith('@exit /b %TG_RC%\r\n')).toBe(true)
  })

  it.runIf(process.platform === 'win32')('runs a non-ASCII command under cmd, returns its exit code and restores the console page', () => {
    const before = spawnSync('cmd.exe', ['/d', '/c', 'chcp'], { encoding: 'utf8', timeout: 20000 }).stdout
    const page = /(\d+)\s*\.?\s*$/.exec(before.trim())?.[1]
    expect(page).toBeDefined()
    const out = runShim(batchShimBody('@echo Zoë ran & cmd /d /c exit 3', 'propagate'))
    expect(out).toContain('Zoë ran')
    expect(out).toContain('RC=3')
    expect(out).toMatch(new RegExp(`(?:^|\\D)${page}\\s*\\.?\\s*(?:\\r?\\n|$)`))
  })
})
