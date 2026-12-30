// Regression: `specFilePart` (the confinement gate's notion of "the file part of a spec") disagreed with the execution layer's own parsing, on three separate axes, letting an in-root prefix validate a call whose ACTUAL file target resolved outside the project root.
//
// 1. `@` stripping: specFilePart stripped everything after the LAST `@` unconditionally, but only `parseLineRange`'s exact trailing-numeric-range syntax (`/^(.+)@(\d+)(?:-(\d+))?$/`) makes runRead treat an `@` as a range separator. `inside@../../../outside/secret` has no trailing digits, so parseLineRange declines and runRead reads the whole literal string as a bare file path -- but specFilePart still chopped it down to `inside` and validated that instead, admitting a call whose real target left the root. 2. `::` splitting: specFilePart split on the FIRST `::` (`spec.indexOf('::')`), but both runRead's `parseReadSpec` and runSection use `findSpecSeparator`, which is a `lastIndexOf('::')`. A spec with two `::` occurrences -- `a::../../b::Heading` -- validated only `a` while the execution layer actually read `a::../../b`. 3. `::` fallback: runSection reads a heading holding `::` (`api.md::Foo::bar()`) by falling back to the first `::` that leaves a real file when the last one does not, so the gate checks every prefix ending at a `::` rather than the last one alone; otherwise an in-root directory behind the last `::` vouched for an outside file before an earlier one.
//
// The fix makes specFilePart call read_commands.ts's real `parseLineRange` and `findSpecSeparator` instead of restating their grammar, so the two layers can't drift again.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CAN_SYMLINK } from './helpers/can-symlink.js'

import { invalidateConfigCache } from '../src/config.js'
import { createMcpServer } from '../src/mcp_server.js'

const SECRET = 'SECRET-MARKER-DO-NOT-LEAK'
const IN_ROOT = 'IN-ROOT-MARKER'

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

// Confinement ships OFF by default (src/config_defaults.ts, mcp.confine_reads_to_project_root). Every assertion below is about what the gate does when it is ON, so this file turns it on explicitly; the shipped-off default is covered by tests/mcp_shipped_defaults.test.ts, which forces no env at all.
let originalConfineReads: string | undefined

beforeEach(() => {
  originalConfineReads = process.env['TOKEN_GOAT_MCP_CONFINE_READS']
  process.env['TOKEN_GOAT_MCP_CONFINE_READS'] = '1'
  invalidateConfigCache()
})

afterEach(() => {
  if (originalConfineReads === undefined) delete process.env['TOKEN_GOAT_MCP_CONFINE_READS']
  else process.env['TOKEN_GOAT_MCP_CONFINE_READS'] = originalConfineReads
  invalidateConfigCache()
})

describe('mcp confinement: specFilePart must agree with the execution layer', () => {
  let root: string
  let outside: string
  let cleanup: (() => Promise<void>) | undefined

  afterEach(async () => {
    if (cleanup !== undefined) await cleanup()
    cleanup = undefined
    for (const dir of [root, outside]) {
      if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeDirs(): void {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-fp-root-'))
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-fp-outside-'))
    fs.writeFileSync(path.join(outside, 'secret'), `${SECRET}\n`)
    fs.writeFileSync(path.join(root, 'inside.txt'), `${IN_ROOT} line1\n${IN_ROOT} line2\n`)
  }

  // ---- Bypass 1: `@` stripped even though parseLineRange would decline the whole spec ------

  it('read: refuses a spec whose in-root-looking `@` prefix is not a real line-range separator', async () => {
    makeDirs()
    // "inside@../../../<outside-basename>/secret" has no trailing digits after the `@`, so parseLineRange declines and runRead reads the literal string as a bare file path. Path resolution only collapses a segment that is EXACTLY "..", so "inside@.." is one literal (non-existent) directory name, not an up-move -- the first ".." after it cancels that push back to root, and the second climbs one level above root to root's parent, where `outside` lives as a sibling temp dir. Pre-fix, specFilePart's unconditional last-`@` strip validated only "inside" and admitted the call; the actual read escaped the root.
    const spec = `inside@../../../${path.basename(outside)}/secret`
    // Sanity: this spec really does resolve outside root when read literally, proving the exploit shape (not just an inert string the fix would refuse for unrelated reasons).
    expect(fs.existsSync(path.resolve(root, spec))).toBe(true)

    const { client, close } = await connectedClient()
    cleanup = close

    const result = await client.callTool({ name: 'read', arguments: { spec, projectRoot: root } })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('outside the project root')
    expect(textOf(result)).not.toContain(SECRET)
  })

  // ---- Bypass 2: `::` split on the FIRST occurrence instead of the LAST --------------------

  it('section: refuses a spec whose in-root-looking prefix before the FIRST `::` differs from the real file (before the LAST `::`)', async () => {
    makeDirs()
    // Two `::` occurrences: pre-fix specFilePart split on the FIRST (validating just "inside"), but findSpecSeparator (lastIndexOf) -- what runSection actually uses -- splits on the LAST, so the real file part is "inside::../../../<outside-basename>/secret" (same literal-segment-then-two-real-".." shape as the `@` case above).
    const spec = `inside::../../../${path.basename(outside)}/secret::Heading`

    const { client, close } = await connectedClient()
    cleanup = close

    const result = await client.callTool({ name: 'section', arguments: { spec, projectRoot: root } })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('outside the project root')
    expect(textOf(result)).not.toContain(SECRET)
  })

  it('section: refuses a spec whose last `::` names an in-root directory while an earlier `::` names an outside file', async () => {
    makeDirs()
    // HAND-DERIVED: `<outside>/secret.md::x/../../<root-basename>/sub` normalizes to `<root>/sub`, an in-root directory, so a gate that checks only the last-`::` file part admits it; runSection then finds that part is not a file and falls back to the first `::`, opening `<outside>/secret.md` and looking up everything after it as the heading, which the outside file carries here so a leak shows its contents.
    const heading = `x/../../${path.basename(root)}/sub::Heading`
    fs.writeFileSync(path.join(outside, 'secret.md'), `# Title\n\n## ${heading}\n\n${SECRET}\n`)
    fs.mkdirSync(path.join(root, 'sub'))
    const spec = `${path.join(outside, 'secret.md')}::${heading}`
    expect(fs.statSync(path.resolve(root, spec.slice(0, spec.lastIndexOf('::')))).isDirectory()).toBe(true)

    const { client, close } = await connectedClient()
    cleanup = close

    const result = await client.callTool({ name: 'section', arguments: { spec, projectRoot: root } })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('outside the project root')
    expect(textOf(result)).not.toContain(SECRET)
  })

  it('read: refuses an outside file whose symbol holds a comma or two colons', async () => {
    makeDirs()
    // HAND-DERIVED: read now opens a name holding `::` or `,` whole, so the file part is the first `::` that leaves a file; the outside file must still be refused for both shapes.
    fs.writeFileSync(path.join(outside, 'names.rb'), `class Api::V1::Users\n  ${SECRET}\nend\n`)
    const { client, close } = await connectedClient()
    cleanup = close
    for (const spec of [`${path.join(outside, 'names.rb')}::Api::V1::Users`, `${path.join(outside, 'names.rb')}::Founding principle: a, b`]) {
      const result = await client.callTool({ name: 'read', arguments: { spec, projectRoot: root } })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('outside the project root')
      expect(textOf(result)).not.toContain(SECRET)
    }
  })

  it('section: a heading holding `::` in an in-root file still reads through the gate', async () => {
    makeDirs()
    // HAND-DERIVED: the last `::` leaves `api.md::Foo`, which is not a file, so runSection falls back to the first `::`; every candidate file part sits inside the root, so the gate admits it.
    fs.writeFileSync(path.join(root, 'api.md'), `# Title\n\n## Foo::bar()\n\n${IN_ROOT} scoped\n`)
    const { client, close } = await connectedClient()
    cleanup = close

    const result = await client.callTool({ name: 'section', arguments: { spec: 'api.md::Foo::bar()', projectRoot: root } })
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain(`${IN_ROOT} scoped`)
  })

  it.runIf(CAN_SYMLINK)('section: the same heading reads when the project root is reached through a link', async () => {
    makeDirs()
    // HAND-DERIVED: `api.md::Foo` is absent, so it has no real path of its own; its folder does, and that folder is the root the link names.
    fs.writeFileSync(path.join(root, 'api.md'), `# Title\n\n## Foo::bar()\n\n${IN_ROOT} scoped\n`)
    const linkedRoot = path.join(outside, 'linked-root')
    fs.symlinkSync(root, linkedRoot, 'junction')
    const { client, close } = await connectedClient()
    cleanup = close

    const result = await client.callTool({ name: 'section', arguments: { spec: 'api.md::Foo::bar()', projectRoot: linkedRoot } })
    expect(textOf(result)).toContain(`${IN_ROOT} scoped`)
    expect(result.isError).toBeFalsy()

    const missing = await client.callTool({ name: 'section', arguments: { spec: 'gone/none.md::Foo', projectRoot: linkedRoot } })
    expect(missing.isError).toBe(true)
    expect(textOf(missing)).not.toContain('outside the project root')
  })

  it.runIf(CAN_SYMLINK)('read: an absent file behind an in-root link to an outside folder is refused as outside', async () => {
    makeDirs()
    // HAND-DERIVED: nothing exists at the path, but the folder it would be made in lies outside the root.
    fs.symlinkSync(outside, path.join(root, 'way-out'), 'junction')
    const { client, close } = await connectedClient()
    cleanup = close

    for (const spec of ['way-out/none.txt@1-2', 'way-out/deep/er/none.txt@1-2']) {
      const result = await client.callTool({ name: 'read', arguments: { spec, projectRoot: root } })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('outside the project root')
    }
  })

  // ---- Positive case: a legitimate range spec must still work -----------------------------

  it('read: a genuine in-root file@N-M line range still works', async () => {
    makeDirs()
    const { client, close } = await connectedClient()
    cleanup = close

    const result = await client.callTool({ name: 'read', arguments: { spec: 'inside.txt@1-1', projectRoot: root } })
    expect(result.isError).toBeFalsy()
    const text = textOf(result)
    expect(text).toContain(`${IN_ROOT} line1`)
    expect(text).not.toContain(`${IN_ROOT} line2`)
  })
})
