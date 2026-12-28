import type * as FsModule from 'node:fs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

// HAND-DERIVED: EBUSY is what Windows raises for a file another program holds; it is scripted on reads of one file, only after token-goat's block is gone from it, so the strip itself succeeds and the later empty-check read fails.
const script = vi.hoisted(() => ({ armedFor: '' as string, marker: '' }))

vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof FsModule>()
  const readFileSync = ((p: unknown, ...rest: unknown[]) => {
    const result = (original.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)
    if (script.armedFor !== '' && String(p) === script.armedFor && !String(result).includes(script.marker)) {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    return result
  }) as typeof original.readFileSync
  return { ...original, default: { ...original, readFileSync }, readFileSync }
})

const { installVisualStudio, uninstallVisualStudio, VISUALSTUDIO_GUIDANCE_BEGIN } = await import('../src/bridges/visualstudio_install.js')

useStubbedHookSelftest()

const ENV_KEYS = ['TOKEN_GOAT_HOME', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'USERPROFILE', 'APPDATA', 'HOME', 'COPILOT_HOME'] as const
let saved: Record<string, string | undefined>
let root: string
let home: string
const originalCwd = process.cwd()

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vs-failed-read-')))
  home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home)
  fs.mkdirSync(project)
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env['TOKEN_GOAT_HOME'] = path.join(root, 'tg')
  process.env['LOCALAPPDATA'] = path.join(root, 'localappdata')
  process.env['XDG_DATA_HOME'] = path.join(root, 'localappdata')
  process.env['APPDATA'] = path.join(root, 'appdata')
  process.env['COPILOT_HOME'] = path.join(root, 'copilot-home')
  process.env['USERPROFILE'] = home
  process.env['HOME'] = home
  process.chdir(project)
  script.armedFor = ''
  script.marker = VISUALSTUDIO_GUIDANCE_BEGIN
})

afterEach(() => {
  script.armedFor = ''
  process.chdir(originalCwd)
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

describe('uninstallVisualStudio when the instructions file cannot be read after the strip', () => {
  it('deletes the file this install created once it reads empty', () => {
    const { instructionsPath } = installVisualStudio()
    expect(fs.existsSync(instructionsPath)).toBe(true)
    uninstallVisualStudio()
    expect(fs.existsSync(instructionsPath)).toBe(false)
  })

  it('keeps the file when the read that decides the delete fails', () => {
    const { instructionsPath } = installVisualStudio()
    script.armedFor = instructionsPath
    uninstallVisualStudio()
    script.armedFor = ''
    expect(fs.existsSync(instructionsPath)).toBe(true)
  })
})
