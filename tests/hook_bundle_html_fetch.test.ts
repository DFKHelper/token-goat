import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HOOK_BUNDLE } from './helpers/bundle.js'

/** Built-bundle row for the on-demand HTML-to-text load: the shipped hook library (dist/token-goat-hook.mjs), not source, must still convert an HTML WebFetch body. The payload follows the harness wire shape recorded in hooks_real_harness_payload_shape.test.ts (tool_response carries `result` and `url`). The markup avoids quotes so the JSON-encoded hook output cannot hide a raw tag behind escaping. */

type HookLibrary = { relayInProcess: (eventName: string, rawPayload: unknown) => Promise<string> }

// Past the 16 KiB default webfetch.compress_min_bytes (config_defaults.ts), or the hook keeps the raw page and the row proves nothing.
const CARDS = '<div><span>item</span></div>\n'.repeat(1000)
const PAGE = `<html><head><script>window.evil = 1</script><style>p { color: red }</style></head><body><p>Converted sentence.</p>\n${CARDS}</body></html>`

describe('built hook bundle converts an HTML WebFetch body', () => {
  let savedCompress: string | undefined
  beforeEach(() => {
    savedCompress = process.env['TOKEN_GOAT_WEB_COMPRESS']
    process.env['TOKEN_GOAT_WEB_COMPRESS'] = '1'
  })
  afterEach(() => {
    if (savedCompress === undefined) delete process.env['TOKEN_GOAT_WEB_COMPRESS']
    else process.env['TOKEN_GOAT_WEB_COMPRESS'] = savedCompress
  })

  it('returns the page as clean text, not raw markup, through the shipped hook entry', async () => {
    const mod = (await import(pathToFileURL(HOOK_BUNDLE).href)) as HookLibrary
    const url = 'https://example.com/converted-page'
    const out = await mod.relayInProcess('post_tool_use', {
      tool_name: 'WebFetch',
      tool_input: { url, prompt: 'summarise' },
      session_id: 'bundle-html-fetch-' + Math.random().toString(36).slice(2),
      tool_response: { bytes: Buffer.byteLength(PAGE), code: 200, codeText: 'OK', durationMs: 42, result: PAGE, url },
    })
    // The sentence ends after one period; a doubled period is not the converted text.
    expect(out).toMatch(/Converted sentence[.](?![.])/)
    expect(out).toContain('item')
    expect(out).not.toContain('<div>')
    expect(out).not.toContain('<p>')
    expect(out).not.toContain('window.evil')
  })
})
