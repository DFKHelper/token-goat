/** The short section receipt: one hidden option carrying a 48-bit nonce and a 32-bit session key. Fixture provenance: HAND-DERIVED (tokens are built from the documented lengths, 12 and 8 hex digits; the old option spellings are copied from the pre-existing receipt tests in hook_hint_commands_run.test.ts). */
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extractTgSurgicalRead } from '../src/bash_extractors.js'
import { normalizePath } from '../src/paths.js'
import { addSectionReadReceipt, resolveSectionReadShortReceipt } from '../src/served_extent.js'

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const SESSION = 'synthetic-short-receipt-session'
const NONCE = '0123456789ab'
const KEY = sha(SESSION).slice(0, 8)
const LONG_NONCE = '0123456789abcdef0123456789abcdef'

describe('the printed receipt is short', () => {
  let saved: string | undefined
  beforeEach(() => {
    saved = process.env['CLAUDE_CODE_SESSION_ID']
  })
  afterEach(() => {
    if (saved === undefined) delete process.env['CLAUDE_CODE_SESSION_ID']
    else process.env['CLAUDE_CODE_SESSION_ID'] = saved
  })

  it('adds one option of at most 40 bytes, with the key, when a session id is known', () => {
    process.env['CLAUDE_CODE_SESSION_ID'] = SESSION
    const base = 'token-goat section "docs/guide.md" "Alpha"'
    const out = addSectionReadReceipt(base)
    expect(out.startsWith(`${base} --_sr `)).toBe(true)
    expect(out.slice(base.length)).toMatch(/^ --_sr [0-9a-f]{12}-[0-9a-f]{8}$/)
    expect(out.slice(base.length).length).toBeLessThanOrEqual(40)
    expect(out).not.toContain('--_section-read')
    expect(out).toContain(`-${KEY}`)
  })

  it('adds the nonce alone without a session id', () => {
    delete process.env['CLAUDE_CODE_SESSION_ID']
    const out = addSectionReadReceipt('token-goat section "a.md" "B"')
    expect(out).toMatch(/ --_sr [0-9a-f]{12}$/)
  })
})

describe('the command matcher reads both spellings', () => {
  const cwd = normalizePath(process.cwd())
  it('reads the short option, separate and attached', () => {
    const a = extractTgSurgicalRead(`token-goat section "guide.md" "Alpha" --_sr ${NONCE}-${KEY}`, cwd)
    expect(a).toMatchObject({ sub: 'section', sectionReadShortReceipt: `${NONCE}-${KEY}` })
    const b = extractTgSurgicalRead(`tg section "guide.md::Alpha" --_sr=${NONCE}-${KEY}`, cwd)
    expect(b).toMatchObject({ sub: 'section', sectionReadShortReceipt: `${NONCE}-${KEY}` })
    expect(a?.spec.endsWith('::Alpha')).toBe(true)
  })
  it('still reads the two old options', () => {
    const old = extractTgSurgicalRead(
      `token-goat section "guide.md" "Alpha" --_section-read-receipt ${LONG_NONCE} --_section-read-session-key ${sha(SESSION)}`,
      cwd,
    )
    expect(old).toMatchObject({ sectionReceiptNonce: LONG_NONCE, sectionReadSessionKey: sha(SESSION) })
  })
})

describe('the hook resolves a short receipt against the session', () => {
  it("names the sidecar of the short key when the key is this session's own, and the session itself without a key", () => {
    expect(resolveSectionReadShortReceipt(SESSION, `${NONCE}-${KEY}`)).toEqual({ sidecarId: `sr-${KEY}`, nonce: NONCE })
    expect(resolveSectionReadShortReceipt(SESSION, NONCE)).toEqual({ sidecarId: SESSION, nonce: NONCE })
  })
  it('refuses a key of another session, and a key of any length but its own', () => {
    expect(resolveSectionReadShortReceipt(SESSION, `${NONCE}-${sha('other').slice(0, 8)}`)).toBeNull()
    expect(resolveSectionReadShortReceipt(SESSION, `${NONCE}-${KEY.slice(0, 4)}`)).toBeNull()
    expect(resolveSectionReadShortReceipt(SESSION, `${NONCE}-${sha(SESSION)}`)).toBeNull()
    expect(resolveSectionReadShortReceipt(SESSION, `${NONCE}-`)).toBeNull()
  })
  it('refuses a nonce that is not 12 lowercase hex digits', () => {
    expect(resolveSectionReadShortReceipt(SESSION, `0123456789a-${KEY}`)).toBeNull()
    expect(resolveSectionReadShortReceipt(SESSION, `0123456789AB-${KEY}`)).toBeNull()
    expect(resolveSectionReadShortReceipt(SESSION, `${LONG_NONCE}-${KEY}`)).toBeNull()
    expect(resolveSectionReadShortReceipt(SESSION, '')).toBeNull()
  })
})
