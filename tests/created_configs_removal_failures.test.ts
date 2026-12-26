/** Uninstall removes a file token-goat created even when its only content is the empty `mcpServers` object an uninstall leaves behind, and it reports a removal that fails for any reason other than the file already being gone. The JetBrains `mcp.json` install writes `{"mcpServers":{...}}`; uninstall takes its own entry out and leaves `{"mcpServers":{}}`, which the content check did not accept, so the ledger record never cleared. A removal that failed was caught and dropped without a word, so an uninstall reported success over a file it had not removed. Fixture provenance: the stub text is the one the JetBrains installer leaves on disk (read from `src/bridges/jetbrains_install.ts`'s write path and `mcp_servers_json.ts`'s `dropEmptyServers`); the forced failure is an in-process throw from a wrapper on `removeFileInScope` for that one path, HAND-DERIVED. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { recordCreatedConfig, removeCreatedIfEmpty } from '../src/bridges/created_configs.js'
import type * as UtilModule from '../src/util.js'

const injected = vi.hoisted(() => ({ failPath: undefined as string | undefined }))

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  return {
    ...actual,
    removeFileInScope: (p: string) => {
      if (p === injected.failPath) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      return actual.removeFileInScope(p)
    },
  }
})

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-created-removal-'))
})

afterEach(() => {
  injected.failPath = undefined
  vi.restoreAllMocks()
  fs.rmSync(TMP, { recursive: true, force: true })
})

function writeFile(name: string, text: string): string {
  const p = path.join(TMP, name)
  fs.writeFileSync(p, text)
  return p
}

describe('removeCreatedIfEmpty', () => {
  it('removes a created file whose only content is an empty mcpServers object', () => {
    const p = writeFile('mcp.json', '{"mcpServers":{}}\n')
    recordCreatedConfig(p)

    removeCreatedIfEmpty(p)

    expect(fs.existsSync(p)).toBe(false)
  })

  it('keeps a file the user wrote that holds the same empty stub', () => {
    const p = writeFile('mcp.json', '{"mcpServers":{}}\n')

    removeCreatedIfEmpty(p)

    expect(fs.readFileSync(p, 'utf8')).toBe('{"mcpServers":{}}\n')
  })

  it('reports a removal that failed for a reason other than the file being gone, and does not throw', () => {
    const p = writeFile('settings.json', '{}\n')
    recordCreatedConfig(p)
    injected.failPath = p
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    expect(() => removeCreatedIfEmpty(p)).not.toThrow()

    const written = stderr.mock.calls.map((call) => String(call[0])).join('')
    expect(written).toContain(p)
    expect(written).toContain('EPERM')
  })

  it('stays silent when the created file is already gone', () => {
    const p = path.join(TMP, 'already-gone.json')
    recordCreatedConfig(p)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    expect(() => removeCreatedIfEmpty(p)).not.toThrow()

    expect(stderr).not.toHaveBeenCalled()
  })
})
