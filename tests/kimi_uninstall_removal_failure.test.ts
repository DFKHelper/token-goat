import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeFs from 'node:fs'
import type * as NodeOs from 'node:os'
import type * as Purge from '../src/purge.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Provenance: removal-failure shape is the EPERM code Node raises when fs.rmSync cannot unlink a path; forced by the wrappers below, not a permission trick.
const injected = vi.hoisted(() => ({ skillDir: '', hookPath: '' }))

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof NodeFs>()
  return {
    ...original,
    rmSync: ((target: NodeFs.PathLike, options?: NodeFs.RmOptions) => {
      if (injected.skillDir !== '' && String(target) === injected.skillDir) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      }
      return original.rmSync(target, options)
    }) as typeof original.rmSync,
  }
})

vi.mock('../src/purge.js', async (importOriginal) => {
  const original = await importOriginal<typeof Purge>()
  return {
    ...original,
    removeHookTargetFile: ((target: string, opts?: Parameters<typeof original.removeHookTargetFile>[1]) => {
      if (injected.hookPath !== '' && target === injected.hookPath) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      }
      return original.removeHookTargetFile(target, opts)
    }) as typeof original.removeHookTargetFile,
  }
})

import * as os from 'node:os'

import { installKimi, kimiHookScriptPath, kimiSkillDir, uninstallKimi } from '../src/bridges/kimi_install.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

let TMP: string
let restoreEntry: () => void
let originalKimiHome: string | undefined
let stderr: string[]
let stderrSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kimi-removal-fail-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
  originalKimiHome = process.env['KIMI_CODE_HOME']
  delete process.env['KIMI_CODE_HOME']
  restoreEntry = pinInstalledEntry(TMP)
  injected.skillDir = ''
  injected.hookPath = ''
  stderr = []
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})

afterEach(() => {
  stderrSpy.mockRestore()
  injected.skillDir = ''
  injected.hookPath = ''
  restoreEntry()
  if (originalKimiHome === undefined) delete process.env['KIMI_CODE_HOME']
  else process.env['KIMI_CODE_HOME'] = originalKimiHome
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('kimi uninstall reports a removal it cannot make and carries on', () => {
  it('reports a failed skill-directory removal on stderr and does not throw', () => {
    installKimi()
    injected.skillDir = kimiSkillDir()
    expect(() => uninstallKimi()).not.toThrow()
    const report = stderr.join('')
    expect(report).toContain(kimiSkillDir())
    expect(report).toContain('EPERM')
    expect(report).toContain('carries on')
  })

  it('reports a failed hook-script removal on stderr and does not throw', () => {
    installKimi()
    injected.hookPath = kimiHookScriptPath()
    expect(() => uninstallKimi()).not.toThrow()
    expect(stderr.join('')).toContain(kimiHookScriptPath())
  })

  it('stays silent when the hook script is already gone', () => {
    installKimi()
    fs.rmSync(kimiHookScriptPath(), { force: true })
    uninstallKimi()
    expect(stderr.join('')).not.toContain('could not remove')
  })
})
