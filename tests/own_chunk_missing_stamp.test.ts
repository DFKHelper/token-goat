import { describe, expect, it } from 'vitest'
import { explainMissingOwnChunk } from '../src/own_chunk_missing.js'

// Provenance: FORMAT-DERIVED. The message shape is Node's ERR_MODULE_NOT_FOUND for a bare package (https://nodejs.org/api/errors.html#err_module_not_found); the stamp strings are made up, as the stamp is opaque to this code.
const PACKAGE_GONE = "Cannot find package 'onnxruntime-web' imported from C:\\x\\dist\\token-goat-chunk-24VJ7EGR.mjs"
const UPGRADED = 'token-goat was upgraded while this session was open'

function missing(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_MODULE_NOT_FOUND' })
}

function build(started: string | undefined, now: string | undefined): { started: string | undefined; now: () => string | undefined; reads: number } {
  const b = { started, reads: 0, now: (): string | undefined => { b.reads += 1; return now } }
  return b
}

describe('a failed load judged by the build stamp', () => {
  it('names the upgrade when a load failed and the bundle changed since the server started', () => {
    const b = build('1:1|1:1', '2:2|2:2')
    const text = explainMissingOwnChunk(missing(PACKAGE_GONE), b)
    expect(text).toContain(UPGRADED)
    expect(text).toContain('Restart')
    expect(b.reads).toBe(1)
  })

  it('keeps the text of a failed load when the bundle is the one that started', () => {
    expect(explainMissingOwnChunk(missing(PACKAGE_GONE), build('1:1', '1:1'))).toBe(PACKAGE_GONE)
  })

  it('keeps the text when either stamp could not be read', () => {
    expect(explainMissingOwnChunk(missing(PACKAGE_GONE), build(undefined, '2:2'))).toBe(PACKAGE_GONE)
    expect(explainMissingOwnChunk(missing(PACKAGE_GONE), build('1:1', undefined))).toBe(PACKAGE_GONE)
  })

  it('keeps the text of any other failure without reading a file', () => {
    const b = build('1:1', '2:2')
    expect(explainMissingOwnChunk(new Error('disk full'), b)).toBe('disk full')
    expect(explainMissingOwnChunk(Object.assign(new Error('denied'), { code: 'EACCES' }), b)).toBe('denied')
    expect(b.reads).toBe(0)
  })
})
