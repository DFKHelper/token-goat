import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { scanReferences } from '../src/purge.js'

// HAND-DERIVED: Claude Code and VS Code read a settings.json with comments, so one the user commented is valid for them; a truly broken file stays ambiguous.
describe('scanReferences on a config that carries comments', () => {
  let root: string
  let saved: string | undefined

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-purge-jsonc-')))
    saved = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude')
    fs.mkdirSync(path.join(root, 'claude'), { recursive: true })
    fs.mkdirSync(path.join(root, 'project'))
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('does not call a settings file with a comment and a trailing comma invalid JSON', () => {
    fs.writeFileSync(path.join(root, 'claude', 'settings.json'), '{\n  // my own note\n  "theme": "dark",\n}\n')

    const scan = scanReferences({ cwd: path.join(root, 'project') })

    expect(scan.ambiguous.filter((m) => m.includes('is not valid JSON'))).toEqual([])
  })

  it('still calls a file that is neither JSON nor JSONC invalid', () => {
    fs.writeFileSync(path.join(root, 'claude', 'settings.json'), '{ not json')

    const scan = scanReferences({ cwd: path.join(root, 'project') })

    expect(scan.ambiguous.some((m) => m.includes('is not valid JSON'))).toBe(true)
  })
})
