import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('../src/config.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), loadConfig: vi.fn() }))

import { runDepDocs } from '../src/dep_docs.js'
import { loadConfig } from '../src/config.js'
import { defaultConfig } from '../src/config_defaults.js'

const mockLoadConfig = vi.mocked(loadConfig)

// Provenance: HAND-DERIVED from Node's module resolution rule (the nearest enclosing node_modules/<name> wins); the folders are built in a temp dir.
describe('runDepDocs, nested package folders', () => {
  let dir: string

  function install(where: string, version: string): void {
    const pkgDir = path.join(where, 'node_modules', 'foo')
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'foo', version }))
  }

  beforeEach(() => {
    mockLoadConfig.mockReturnValue(defaultConfig())
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dep-docs-nest-')))
    fs.mkdirSync(path.join(dir, 'proj', 'packages', 'a'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'proj', 'package.json'), '{"name":"proj"}')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('documents the copy installed beside the named project folder, not the root copy', () => {
    install(path.join(dir, 'proj'), '1.0.0')
    install(path.join(dir, 'proj', 'packages', 'a'), '2.0.0')
    const { text, code } = runDepDocs({ packageName: 'foo', projectRoot: path.join(dir, 'proj', 'packages', 'a') })
    expect(code).toBe(0)
    expect(text).toContain('2.0.0')
    expect(text).not.toContain('1.0.0')
  })

  it('walks up from the current folder to the first installed copy', () => {
    install(path.join(dir, 'proj', 'packages'), '3.0.0')
    install(path.join(dir, 'proj'), '1.0.0')
    const prev = process.cwd()
    process.chdir(path.join(dir, 'proj', 'packages', 'a'))
    try {
      const { text, code } = runDepDocs({ packageName: 'foo' })
      expect(code).toBe(0)
      expect(text).toContain('3.0.0')
    } finally {
      process.chdir(prev)
    }
  })

  it('stops at the project root: a copy above it is not used', () => {
    install(dir, '9.0.0')
    const { text, code } = runDepDocs({ packageName: 'foo', projectRoot: path.join(dir, 'proj', 'packages', 'a') })
    expect(code).toBe(1)
    expect(text).toContain('not found')
  })
})
