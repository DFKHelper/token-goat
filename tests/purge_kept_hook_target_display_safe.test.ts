/** `removeHookTargetFile` says on stderr which hook target it kept; the path is file-derived text and must reach the terminal with control and format characters escaped. Provenance: HAND-DERIVED, a name holding U+202E (a bidirectional override, general category Cf) is the input `displaySafeText` in src/paths.ts documents it escapes. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { removeHookTargetFile } from '../src/purge.js'

const ENV_KEYS = ['CLAUDE_CONFIG_DIR'] as const

let root: string
let saved: Record<string, string | undefined>
let origCwd: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-purge-safe-')))
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  origCwd = process.cwd()
  process.env['CLAUDE_CONFIG_DIR'] = path.join(root, 'claude')
  fs.mkdirSync(path.join(root, 'project'), { recursive: true })
  process.chdir(path.join(root, 'project'))
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(origCwd)
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('removeHookTargetFile kept notice', () => {
  it('prints the kept path with a format character escaped', () => {
    const target = path.join(root, 'native', 'tg-hook\u202e.exe')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, 'x')
    const settings = path.join(root, 'claude', 'settings.json')
    fs.mkdirSync(path.dirname(settings), { recursive: true })
    fs.writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `"${target}" --harness claudecode` }] }] } }))
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stderr.write)

    expect(removeHookTargetFile(target)).toBe(false)

    const text = written.join('')
    expect(text).toContain('kept')
    expect(text).not.toContain('\u202e')
    expect(text).toContain('tg-hook')
    expect(fs.existsSync(target)).toBe(true)
  })
})
