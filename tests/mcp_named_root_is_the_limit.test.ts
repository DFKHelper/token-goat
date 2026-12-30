/** The MCP server never looks a printed path up above the folder it was asked about: every call names a project root, so the command line's subfolder fallback is off for the whole server process, also when the folder named is the server's own current folder. Provenance: HAND-DERIVED. The layout (a repository with a `.git` folder, a `rootfile.ts` at its root, an empty `sub` folder) is invented here. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createMcpServer } from '../src/mcp_server.js'
import { projectRootFallback } from '../src/spec_path.js'

let root: string
let sub: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-named-root-')))
  fs.mkdirSync(path.join(root, '.git'))
  sub = path.join(root, 'sub')
  fs.mkdirSync(sub)
  fs.writeFileSync(path.join(root, 'rootfile.ts'), 'export function rootOnlyFunction(): number {\n  return 1\n}\n')
  vi.spyOn(process, 'cwd').mockImplementation(() => sub)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('the MCP server and the subfolder fallback', () => {
  it('the fallback answers from a subfolder until the server is created, and never after', async () => {
    expect(projectRootFallback('rootfile.ts', sub)?.toLowerCase()).toBe(path.join(root, 'rootfile.ts').toLowerCase())
    const server = await createMcpServer()
    try {
      expect(projectRootFallback('rootfile.ts', sub)).toBeNull()
    } finally {
      await server.close()
    }
  })
})
