/** OpenAPI reading for split specs and Swagger 2 types. Spec shapes are FORMAT-DERIVED from the OpenAPI 3.0.3 "Path Item Object" ($ref field) and "Parameter Object" sections (spec.openapis.org/oas/v3.0.3) and the Swagger 2.0 "Parameter Object" section (swagger.io/specification/v2/). Expected values are HAND-DERIVED from those texts, not from the implementation. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('../src/config.js', () => ({
  loadConfig: vi.fn(),
}))

import { extractOperations, externalPathItemRefs, formatOpenApiOutline, formatOperationDetail, listOperations } from '../src/openapi_query.js'
import { runOpenApiOutline } from '../src/read_structured_data.js'
import { loadConfig } from '../src/config.js'

/** Capture stdout and stderr of a synchronous call. */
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

describe('path items that are a $ref', () => {
  it('opens a path item that points into the same file', () => {
    const spec = {
      openapi: '3.1.0',
      paths: { '/a': { $ref: '#/components/pathItems/shared' } },
      components: { pathItems: { shared: { get: { operationId: 'getA', responses: { '200': { description: 'OK' } } } } } },
    }
    const ops = extractOperations(spec)
    expect(ops.map((o) => `${o.method} ${o.path} ${o.operationId}`)).toEqual(['GET /a getA'])
    expect(listOperations(spec).map((o) => o.operationId)).toEqual(['getA'])
  })

  it('follows a chain of same-file references to the path item', () => {
    const spec = {
      paths: { '/a': { $ref: '#/x-one' } },
      'x-one': { $ref: '#/x-two' },
      'x-two': { put: { operationId: 'putA', responses: {} } },
    }
    expect(listOperations(spec).map((o) => o.operationId)).toEqual(['putA'])
  })

  it('ends on a reference that points at itself and on a cycle, and still lists the other paths', () => {
    const spec = {
      paths: {
        '/self': { $ref: '#/paths/~1self' },
        '/p': { $ref: '#/x-q' },
        '/ok': { get: { operationId: 'ok', responses: {} } },
      },
      'x-q': { $ref: '#/paths/~1p' },
    }
    expect(listOperations(spec).map((o) => o.operationId)).toEqual(['ok'])
  })

  it('counts the path items that point to another file and names the first', () => {
    const spec = {
      paths: {
        '/b': { $ref: './other.yaml#/paths/~1b' },
        '/c': { $ref: 'https://example.invalid/c.yaml' },
        '/ok': { get: { operationId: 'ok', responses: {} } },
      },
    }
    expect(externalPathItemRefs(spec)).toEqual({ count: 2, first: './other.yaml#/paths/~1b' })
    expect(externalPathItemRefs({ paths: {} })).toEqual({ count: 0 })
  })

  describe('the outline command', () => {
    let tempDir: string
    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-openapi-split-'))
      vi.mocked(loadConfig).mockReturnValue({
        redaction: { custom_patterns: [], strict: false },
        overflow_guard: { enabled: true, max_tokens: 25000 },
      } as unknown as ReturnType<typeof loadConfig>)
    })
    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('says how many path items it did not open and the first one', () => {
      const f = path.join(tempDir, 'openapi.json')
      fs.writeFileSync(f, JSON.stringify({ paths: { '/b': { $ref: './other.yaml#/paths/~1b' }, '/ok': { get: { operationId: 'ok', responses: {} } } } }))
      const { stdout, stderr } = capture(() => { runOpenApiOutline({ file: f }) })
      expect(stdout).toContain('[ok]')
      expect(stderr).toContain('1 path item points to another file')
      expect(stderr).toContain('./other.yaml#/paths/~1b')
    })
  })
})

describe('Swagger 2 parameters', () => {
  it('shows type, enum, items and limits', () => {
    const [op] = extractOperations({
      swagger: '2.0',
      paths: {
        '/s': {
          get: {
            parameters: [
              { name: 'status', in: 'query', type: 'array', items: { type: 'string', enum: ['open', 'shut'] }, collectionFormat: 'multi' },
              { name: 'size', in: 'query', type: 'integer', enum: [1, 2], minimum: 1, maximum: 9 },
            ],
            responses: {},
          },
        },
      },
    })
    const text = formatOperationDetail(op as NonNullable<typeof op>)
    expect(text).toContain('"type": "array"')
    expect(text).toContain('"open"')
    expect(text).toContain('"collectionFormat": "multi"')
    expect(text).toContain('"minimum": 1')
    expect(text).toContain('"maximum": 9')
    expect(text).toContain('"enum"')
  })

  it('keeps an OpenAPI 3 parameter printing its schema once, with no type line of its own', () => {
    const [op] = extractOperations({ openapi: '3.0.0', paths: { '/s': { get: { parameters: [{ name: 'n', in: 'query', schema: { type: 'integer' } }], responses: {} } } } })
    const text = formatOperationDetail(op as NonNullable<typeof op>)
    expect(text.match(/"type": "integer"/g)).toHaveLength(1)
  })
})

describe('shared and own parameters that are references', () => {
  it('lets an operation parameter replace a shared one when both are references', () => {
    const [op] = extractOperations({
      openapi: '3.0.0',
      paths: { '/u/{id}': { parameters: [{ $ref: '#/components/parameters/shared' }], get: { parameters: [{ $ref: '#/components/parameters/own' }], responses: {} } } },
      components: {
        parameters: {
          shared: { name: 'id', in: 'path', required: true, description: 'shared one' },
          own: { name: 'id', in: 'path', required: true, description: 'own one' },
        },
      },
    })
    expect((op as NonNullable<typeof op>).parameters).toEqual([{ name: 'id', in: 'path', required: true, description: 'own one' }])
  })

  it('lets a written-out operation parameter replace a shared reference', () => {
    const [op] = extractOperations({
      openapi: '3.0.0',
      paths: { '/u/{id}': { parameters: [{ $ref: '#/components/parameters/shared' }], get: { parameters: [{ name: 'id', in: 'path', description: 'own one' }], responses: {} } } },
      components: { parameters: { shared: { name: 'id', in: 'path', description: 'shared one' } } },
    })
    expect((op as NonNullable<typeof op>).parameters).toEqual([{ name: 'id', in: 'path', description: 'own one' }])
  })

  it('keeps a shared reference that points nowhere', () => {
    const [op] = extractOperations({ paths: { '/u': { parameters: [{ $ref: '#/nope' }], get: { parameters: [{ name: 'a', in: 'query' }], responses: {} } } } })
    expect((op as NonNullable<typeof op>).parameters).toHaveLength(2)
  })
})

describe('the outline line of an operation', () => {
  it('cannot be forged by a line break in a summary, a path, an id or a tag', () => {
    const text = formatOpenApiOutline([
      { method: 'GET', path: '/a\nPOST /forged', operationId: 'id\nDELETE /forged', summary: 'one\nPUT /forged [x]', tags: ['t\nPATCH /forged'] },
    ])
    expect(text.split('\n')).toHaveLength(1)
  })
})
