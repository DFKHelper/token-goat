// `confine_reads_to_project_root` stops a caller traversing OUT of the root it is given. It does not constrain WHICH root the caller supplies: every MCP tool takes an optional `projectRoot`, and MCP tool arguments are model-generated -- the same untrusted channel confinement exists to defend against. So a caller that names its own root is confined to a boundary it chose, which is no boundary at all for a deployment where MCP is the only path to the filesystem.
//
// `mcp.allowed_roots` pins that choice. It is EMPTY by default, so the shipped behaviour is unchanged and the documented multi-root contract (`projectRoot` exists precisely because the server's cwd is often not the workspace root) still holds. Non-empty, it refuses any resolved root outside every listed entry.
//
// The allowlist is read from the SERVER's config, not the request's resolved root -- the inverse of what mcp_server_confine_reads_config_scoping.test.ts pins for confine_reads_to_project_root, and deliberately so: a workspace may decide its own confinement, but it must not be able to ship a project config that authorises itself past the operator's allowlist.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { rmInSandbox } from './helpers/sandbox-rm.js'
import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'

// These cases call tools that are opt-in by default; name them all so the server registers them.
process.env['TOKEN_GOAT_MCP_TOOLS'] = ALL_MCP_TOOLS_ENV

const { createMcpServer } = await import('../src/mcp_server.js')
const { invalidateConfigCache } = await import('../src/config.js')

async function connectedClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = await createMcpServer()
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

function textOf(result: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((result as any).content as any[])[0].text as string
}

describe('mcp allowed_roots', () => {
  let allowedRoot: string
  let otherRoot: string
  let cleanup: (() => Promise<void>) | undefined
  let originalEnv: string | undefined

  beforeEach(() => {
    originalEnv = process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS']
    allowedRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-allowroots-in-')))
    otherRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-allowroots-out-')))
    fs.writeFileSync(path.join(allowedRoot, 'inside.txt'), 'INSIDE-CONTENT\n')
    fs.writeFileSync(path.join(otherRoot, 'outside.txt'), 'OUTSIDE-CONTENT\n')
    invalidateConfigCache()
  })

  afterEach(async () => {
    if (originalEnv === undefined) delete process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS']
    else process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = originalEnv
    invalidateConfigCache()
    if (cleanup !== undefined) await cleanup()
    cleanup = undefined
    for (const d of [allowedRoot, otherRoot]) fs.rmSync(d, { recursive: true, force: true })
  })

  // The load-bearing non-breaking assertion: with no allowlist configured, an arbitrary caller- supplied root is still honoured exactly as before. If this ever goes red the default stopped being a no-op and the multi-root contract broke.
  it('empty allowlist (the default) leaves an arbitrary caller-supplied projectRoot working', async () => {
    delete process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS']
    invalidateConfigCache()
    const { client, close } = await connectedClient()
    cleanup = close
    const result = await client.callTool({ name: 'grep', arguments: { pattern: 'OUTSIDE-CONTENT', path: [otherRoot], projectRoot: otherRoot } })
    expect(textOf(result)).not.toContain('mcp.allowed_roots')
    expect(textOf(result)).toContain('OUTSIDE-CONTENT')
  })

  it('refuses a projectRoot outside every allowed root, naming the setting that refused it', async () => {
    process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
    invalidateConfigCache()
    const { client, close } = await connectedClient()
    cleanup = close
    const result = await client.callTool({ name: 'grep', arguments: { pattern: 'OUTSIDE-CONTENT', path: [otherRoot], projectRoot: otherRoot } })
    expect(textOf(result)).toContain('mcp.allowed_roots')
    expect(textOf(result)).not.toContain('OUTSIDE-CONTENT')
  })

  it('allows a projectRoot that is a subdirectory of an allowed root, not just an exact match', async () => {
    const sub = path.join(allowedRoot, 'nested')
    fs.mkdirSync(sub)
    fs.writeFileSync(path.join(sub, 'nested.txt'), 'NESTED-CONTENT\n')
    process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
    invalidateConfigCache()
    const { client, close } = await connectedClient()
    cleanup = close
    const result = await client.callTool({ name: 'grep', arguments: { pattern: 'NESTED-CONTENT', path: [sub], projectRoot: sub } })
    expect(textOf(result)).not.toContain('mcp.allowed_roots')
    expect(textOf(result)).toContain('NESTED-CONTENT')
  })

  // Multi-entry parsing on this platform's own delimiter: a single-entry test would pass even if the value were consumed whole without ever being split.
  it('parses a multi-entry env value on this platform delimiter, admitting a root listed second', async () => {
    process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = [otherRoot, allowedRoot].join(path.delimiter)
    invalidateConfigCache()
    const { client, close } = await connectedClient()
    cleanup = close
    const result = await client.callTool({ name: 'grep', arguments: { pattern: 'INSIDE-CONTENT', path: [allowedRoot], projectRoot: allowedRoot } })
    expect(textOf(result)).not.toContain('mcp.allowed_roots')
    expect(textOf(result)).toContain('INSIDE-CONTENT')
  })

  // Regression: the allowlist check lived inside confineTargets, which only these tools reach -- the ones that validate an individual file path. `semantic`, `index_status`, `map` and `changed` resolve a caller-supplied root and read no path of their own, so they never called it and were never checked: naming any directory on the machine returned that directory's inventory, symbols, indexed chunks or diff hunks straight past the operator's allowlist. The check now sits on the one function that resolves a caller's root, so a tool is covered by construction rather than by remembering to ask.
  it.each(['semantic', 'index_status', 'map', 'changed'])(
    'refuses a projectRoot outside the allowlist for the path-less tool %s',
    async (tool) => {
      process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
      invalidateConfigCache()
      const { client, close } = await connectedClient()
      cleanup = close
      const args: Record<string, unknown> = { projectRoot: otherRoot }
      if (tool === 'semantic') args['query'] = 'anything at all'
      const result = await client.callTool({ name: tool, arguments: args })
      expect(
        textOf(result),
        `${tool} answered for a root outside mcp.allowed_roots instead of refusing`,
      ).toContain('mcp.allowed_roots')
    },
  )

  it.each(['semantic', 'index_status', 'map', 'changed'])(
    'still answers for an allowed root for the path-less tool %s',
    async (tool) => {
      process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
      invalidateConfigCache()
      const { client, close } = await connectedClient()
      cleanup = close
      const args: Record<string, unknown> = { projectRoot: allowedRoot }
      if (tool === 'semantic') args['query'] = 'anything at all'
      const result = await client.callTool({ name: tool, arguments: args })
      expect(textOf(result)).not.toContain('mcp.allowed_roots')
    },
  )

  // The allowlist and the traversal guard are separate operator policies. They shared a function, so turning the traversal guard off returned early and voided the allowlist for every tool.
  it('still refuses an out-of-allowlist root when confine_reads_to_project_root is off', async () => {
    process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
    process.env['TOKEN_GOAT_MCP_CONFINE_READS'] = '0'
    invalidateConfigCache()
    const { client, close } = await connectedClient()
    cleanup = close
    try {
      const result = await client.callTool({ name: 'grep', arguments: { pattern: 'OUTSIDE-CONTENT', path: [otherRoot], projectRoot: otherRoot } })
      expect(
        textOf(result),
        'turning off the traversal guard also turned off the root allowlist',
      ).toContain('mcp.allowed_roots')
      expect(textOf(result)).not.toContain('OUTSIDE-CONTENT')
    } finally {
      delete process.env['TOKEN_GOAT_MCP_CONFINE_READS']
      invalidateConfigCache()
    }
  })

  it('permits reads outside projectRoot when confine_reads_to_project_root is disabled by default', async () => {
    delete process.env['TOKEN_GOAT_MCP_CONFINE_READS']
    delete process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS']
    invalidateConfigCache()
    const { client, close } = await connectedClient()
    cleanup = close
    const targetFile = path.join(otherRoot, 'outside.txt')
    const result = await client.callTool({
      name: 'grep',
      arguments: { pattern: 'OUTSIDE-CONTENT', path: [targetFile], projectRoot: allowedRoot },
    })
    expect(textOf(result)).toContain('OUTSIDE-CONTENT')
    expect(textOf(result)).not.toContain('refused: target is outside')
  })

  it('permits auxiliary skill paths even when confine_reads_to_project_root is enabled', async () => {
    process.env['TOKEN_GOAT_MCP_CONFINE_READS'] = '1'
    invalidateConfigCache()
    const skillsDir = path.join(os.homedir(), '.claude', 'skills', 'test-skill-' + Date.now())
    try {
      fs.mkdirSync(skillsDir, { recursive: true })
      const skillFile = path.join(skillsDir, 'SKILL.md')
      fs.writeFileSync(skillFile, '# Auxiliary Skill Content\n')

      const { client, close } = await connectedClient()
      cleanup = close
      const result = await client.callTool({
        name: 'grep',
        arguments: { pattern: 'Auxiliary Skill Content', path: [skillFile], projectRoot: allowedRoot },
      })
      expect(textOf(result)).toContain('Auxiliary Skill Content')
    } finally {
      delete process.env['TOKEN_GOAT_MCP_CONFINE_READS']
      invalidateConfigCache()
      rmInSandbox(skillsDir)
    }
  })

  // Editor extension assets: the root comes from the running executable, never from a caller-named path.
  describe('editor extension paths', () => {
    const realExecPath = process.execPath
    const winIt = process.platform === 'win32' ? it : it.skip
    let fakeRoot: string
    let fakeFile: string
    let editorInstall: string | undefined
    let savedConfineReads: string | undefined

    beforeEach(() => {
      fakeRoot = path.join(otherRoot, 'resources', 'app', 'extensions', 'x')
      fs.mkdirSync(fakeRoot, { recursive: true })
      fakeFile = path.join(fakeRoot, 'prompt.md')
      fs.writeFileSync(fakeFile, 'FAKE-ASSET-CONTENT\n')
      savedConfineReads = process.env['TOKEN_GOAT_MCP_CONFINE_READS']
      process.env['TOKEN_GOAT_MCP_CONFINE_READS'] = '1'
      invalidateConfigCache()
    })

    afterEach(() => {
      process.execPath = realExecPath
      if (savedConfineReads === undefined) {
        delete process.env['TOKEN_GOAT_MCP_CONFINE_READS']
      } else {
        process.env['TOKEN_GOAT_MCP_CONFINE_READS'] = savedConfineReads
      }
      invalidateConfigCache()
      if (editorInstall !== undefined) fs.rmSync(editorInstall, { recursive: true, force: true })
      editorInstall = undefined
    })

    it('refuses a made-up resources/app/extensions projectRoot when mcp.allowed_roots is set', async () => {
      process.execPath = path.join(allowedRoot, 'node')
      process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
      invalidateConfigCache()
      const { client, close } = await connectedClient()
      cleanup = close
      const result = await client.callTool({ name: 'grep', arguments: { pattern: 'FAKE-ASSET-CONTENT', path: [fakeFile], projectRoot: fakeRoot } })
      expect(textOf(result), 'a made-up extension folder named as projectRoot passed mcp.allowed_roots').toContain('mcp.allowed_roots')
      expect(textOf(result)).not.toContain('FAKE-ASSET-CONTENT')
    })

    it('refuses a made-up resources/app/extensions file read through an allowed projectRoot', async () => {
      process.execPath = path.join(allowedRoot, 'node')
      process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
      invalidateConfigCache()
      const { client, close } = await connectedClient()
      cleanup = close
      const result = await client.callTool({ name: 'grep', arguments: { pattern: 'FAKE-ASSET-CONTENT', path: [fakeFile], projectRoot: allowedRoot } })
      expect(textOf(result), 'a made-up extension file was read through an allowed projectRoot').toContain('mcp.allowed_roots')
      expect(textOf(result)).not.toContain('FAKE-ASSET-CONTENT')
    })

    it('refuses a made-up resources/app/extensions file when mcp.allowed_roots is unset', async () => {
      process.execPath = path.join(allowedRoot, 'node')
      delete process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS']
      invalidateConfigCache()
      const { client, close } = await connectedClient()
      cleanup = close
      const result = await client.callTool({ name: 'grep', arguments: { pattern: 'FAKE-ASSET-CONTENT', path: [fakeFile], projectRoot: allowedRoot } })
      expect(textOf(result), 'a made-up extension file was read with mcp.allowed_roots unset').toContain('mcp.allowed_roots')
      expect(textOf(result)).not.toContain('FAKE-ASSET-CONTENT')
    })

    winIt('refuses the made-up path spelled in upper case, since Windows paths compare without case', async () => {
      process.execPath = path.join(allowedRoot, 'node')
      process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
      invalidateConfigCache()
      const { client, close } = await connectedClient()
      cleanup = close
      const upper = path.join(otherRoot, 'RESOURCES', 'APP', 'EXTENSIONS', 'X', 'prompt.md')
      const result = await client.callTool({ name: 'grep', arguments: { pattern: 'FAKE-ASSET-CONTENT', path: [upper], projectRoot: allowedRoot } })
      expect(textOf(result), 'an upper-case made-up extension path was read past the allowlist').toContain('mcp.allowed_roots')
      expect(textOf(result)).not.toContain('FAKE-ASSET-CONTENT')
    })

    it('still reads an asset under the running editor install, found from its own executable', async () => {
      editorInstall = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-allowroots-editor-')))
      const assetDir = path.join(editorInstall, 'resources', 'app', 'extensions', 'x')
      fs.mkdirSync(assetDir, { recursive: true })
      fs.writeFileSync(path.join(assetDir, 'prompt.md'), 'EDITOR-ASSET-CONTENT\n')
      process.execPath = path.join(editorInstall, 'Code.exe')
      process.env['TOKEN_GOAT_MCP_ALLOWED_ROOTS'] = allowedRoot
      invalidateConfigCache()
      const { client, close } = await connectedClient()
      cleanup = close
      const result = await client.callTool({ name: 'grep', arguments: { pattern: 'EDITOR-ASSET-CONTENT', path: [path.join(assetDir, 'prompt.md')], projectRoot: allowedRoot } })
      expect(textOf(result)).toContain('EDITOR-ASSET-CONTENT')
    })
  })
})
