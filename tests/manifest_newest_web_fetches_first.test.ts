/** The compaction manifest must list the newest web fetches first, so the row cap drops the oldest page and not the last one fetched. Provenance: HAND-DERIVED. The expected order follows from the order recordWebFetch was called here; live cache ids are PRODUCER output (storeWebOutput writes the body and returns its id). */

import { afterEach, describe, expect, it } from 'vitest'
import { buildManifest } from '../src/manifest.js'
import { exportSessionState, importSessionState, recordWebFetch } from '../src/session.js'
import { clearModuleCaches } from '../src/reset.js'
import { storeWebOutputOrThrow } from './helpers/web_output_store.js'

const EMPTY_STATE = JSON.parse(JSON.stringify(exportSessionState()))

afterEach(() => {
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
  clearModuleCaches()
})

function fetchPage(url: string, prompt: string): string {
  const id = storeWebOutputOrThrow(url, `body of ${url}`, `key-${url}-${prompt}`)
  recordWebFetch(url, prompt, id)
  return id
}

describe('newest web fetches first', () => {
  it('prints the last page fetched when more pages were fetched than the manifest can hold', () => {
    clearModuleCaches()
    for (let i = 0; i < 60; i++) fetchPage(`https://example.com/page-${String(i).padStart(3, '0')}`, '')
    const text = buildManifest('sid-web-order')
    expect(text).toContain('page-059')
    expect(text).not.toContain('page-000')
    expect(text.indexOf('page-059')).toBeLessThan(text.indexOf('page-058'))
  })

  it('keeps two fetches of one address under different prompts as two rows', () => {
    clearModuleCaches()
    fetchPage('https://example.com/same', 'first prompt')
    fetchPage('https://example.com/same', 'second prompt')
    const text = buildManifest('sid-web-two-prompts')
    expect(text).toContain('prompt: "first prompt"')
    expect(text).toContain('prompt: "second prompt"')
    expect(text.indexOf('second prompt')).toBeLessThan(text.indexOf('first prompt'))
  })
})
