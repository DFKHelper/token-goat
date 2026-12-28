// openapi-outline lists operations without expanding a reference, caps its --json form, and lists 3.1 webhooks. Provenance: HAND-DERIVED for the paths specs (built in the test); FORMAT-DERIVED for `webhooks`, whose shape (a map of name to path item, no leading slash) is read off https://spec.openapis.org/oas/v3.1.0#oas-webhooks.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/config.js', () => ({ loadConfig: vi.fn() }))

// Every read of a schema under components is counted, so the work a command does on references is a number and not a time.
const work = vi.hoisted(() => ({ schemaReads: 0 }))

vi.mock('../src/openapi_query.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown> & { parseOpenApiSpec: (text: string, filePath: string) => unknown }>()
  return {
    ...real,
    parseOpenApiSpec: (text: string, filePath: string): unknown => {
      const spec = real.parseOpenApiSpec(text, filePath) as { components?: { schemas?: Record<string, unknown> } }
      const schemas = spec.components?.schemas
      if (schemas !== undefined) {
        for (const [name, value] of Object.entries(schemas)) {
          Object.defineProperty(schemas, name, { get: () => { work.schemaReads++; return value }, enumerable: true, configurable: true })
        }
      }
      return spec
    },
  }
})

import { loadConfig } from '../src/config.js'
import { runOpenApiOp, runOpenApiOutline } from '../src/read_structured_data.js'

const mockLoadConfig = vi.mocked(loadConfig)

function setCap(maxTokens: number): void {
  mockLoadConfig.mockReturnValue({ redaction: { custom_patterns: [], strict: false }, overflow_guard: { enabled: true, max_tokens: maxTokens } } as unknown as ReturnType<typeof loadConfig>)
}

function capture(fn: () => void): { stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = (s: string) => { stderr += s; return true }
  try {
    fn()
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stdout as any).write = origOut
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stderr as any).write = origErr
  }
  return { stdout, stderr }
}

/** A spec of `count` operations, each answering with a reference to one shared schema. */
function bigSpec(count: number): unknown {
  const paths: Record<string, unknown> = {}
  for (let i = 0; i < count; i++) {
    paths[`/things/${i}`] = {
      get: {
        operationId: `getThing${i}`,
        summary: `Fetch thing number ${i}`,
        tags: ['things'],
        parameters: [{ $ref: '#/components/schemas/Param' }],
        responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Thing' } } } } },
      },
    }
  }
  return { openapi: '3.0.0', paths, components: { schemas: { Thing: { type: 'object', properties: { id: { type: 'string' } } }, Param: { name: 'p', in: 'query' } } } }
}

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-openapi-work-'))
  work.schemaReads = 0
  setCap(25000)
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function writeSpec(name: string, spec: unknown): string {
  const f = path.join(dir, name)
  fs.writeFileSync(f, JSON.stringify(spec))
  return f
}

describe('openapi-outline does no reference work', () => {
  it('expands no reference for an outline of 200 operations, in the text form', () => {
    const f = writeSpec('big.json', bigSpec(200))
    const { stdout } = capture(() => { expect(runOpenApiOutline({ file: f })).toBe(0) })
    expect(stdout).toContain('getThing199')
    expect(work.schemaReads).toBe(0)
  })

  it('expands no reference for an outline of 200 operations, in the --json form', () => {
    const f = writeSpec('big.json', bigSpec(200))
    const { stdout } = capture(() => { expect(runOpenApiOutline({ file: f, json: true }) ).toBe(0) })
    expect((JSON.parse(stdout) as unknown[]).length).toBe(200)
    expect(work.schemaReads).toBe(0)
  })
})

describe('openapi-outline --json holds the output cap', () => {
  it('prints valid JSON that says it was cut, and names the command for one operation', () => {
    const f = writeSpec('big.json', bigSpec(200))
    setCap(300)
    const { stdout, stderr } = capture(() => { expect(runOpenApiOutline({ file: f, json: true })).toBe(0) })
    const cut = JSON.parse(stdout) as { items: unknown[]; truncated: boolean; totalCount: number }
    expect(cut.truncated).toBe(true)
    expect(cut.totalCount).toBe(200)
    expect(cut.items.length).toBeGreaterThan(0)
    expect(cut.items.length).toBeLessThan(200)
    expect(stderr).toContain(`shows ${cut.items.length} of 200 operations`)
    expect(stderr).toContain('openapi-op')
  })

  it('keeps a listing that fits as the bare array it always was', () => {
    const f = writeSpec('small.json', bigSpec(3))
    const { stdout, stderr } = capture(() => { expect(runOpenApiOutline({ file: f, json: true })).toBe(0) })
    expect(Array.isArray(JSON.parse(stdout))).toBe(true)
    expect(stderr).toBe('')
  })
})

describe('openapi 3.1 webhooks', () => {
  const hooks = {
    openapi: '3.1.0',
    info: { title: 'Hooks only', version: '1.0.0' },
    webhooks: { newOrder: { post: { operationId: 'onNewOrder', responses: { '200': { description: 'ok' } } } } },
  }

  it('lists a webhook-only document and marks the row as a webhook', () => {
    const f = writeSpec('hooks.json', hooks)
    const { stdout } = capture(() => { expect(runOpenApiOutline({ file: f })).toBe(0) })
    expect(stdout).not.toContain('no operations found')
    expect(stdout).toContain('newOrder')
    expect(stdout).toContain('onNewOrder')
    expect(stdout).toContain('webhook')
  })

  it('marks the row in the --json form', () => {
    const f = writeSpec('hooks.json', hooks)
    const { stdout } = capture(() => { runOpenApiOutline({ file: f, json: true }) })
    const rows = JSON.parse(stdout) as Array<{ path: string; webhook?: boolean }>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ path: 'newOrder', webhook: true })
  })

  it('lets openapi-op open a webhook by operationId and by METHOD name', () => {
    const f = writeSpec('hooks.json', hooks)
    const byId = capture(() => { expect(runOpenApiOp({ file: f, operation: 'onNewOrder' })).toBe(0) })
    expect(byId.stdout).toContain('onNewOrder')
    const byName = capture(() => { expect(runOpenApiOp({ file: f, operation: 'POST newOrder' })).toBe(0) })
    expect(byName.stdout).toContain('200')
  })

  it('lists webhooks after the paths of a document that has both', () => {
    const f = writeSpec('both.json', { ...(bigSpec(1) as object), webhooks: hooks.webhooks })
    const { stdout } = capture(() => { runOpenApiOutline({ file: f }) })
    expect(stdout.indexOf('getThing0')).toBeGreaterThanOrEqual(0)
    expect(stdout.indexOf('getThing0')).toBeLessThan(stdout.indexOf('newOrder'))
  })
})
