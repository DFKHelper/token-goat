// Provenance: FORMAT-DERIVED. A poll snapshot id is `bgpoll_` or `taskpoll_` followed by a 16-hex fingerprint, read off pollCacheId in src/hooks_bashoutput.ts (`${blobPrefix}_${shortFingerprint(...)}`, shortFingerprint = the first 16 hex of a sha256). The sample hex and the secret-shaped run are HAND-DERIVED.
import { describe, expect, it } from 'vitest'

import { loadConfigOrDefaults } from '../src/config.js'
import { redactStoredRecord, RECORD_STRUCTURAL } from '../src/disk_cache.js'

const HEX16 = '9f3ac07e5b21d84c'
const SECRET_SHAPED = 'Zq8Lr2Vb9Xk4Mn7Tp1Ws6Yc3Hd5Jf0GuRe8Ka2'
const STRICT_CONFIG = (() => {
  const base = loadConfigOrDefaults(() => {
    throw new Error('no config file')
  })
  return { ...base, redaction: { ...base.redaction, strict: true } }
})()

describe('structural id fields survive the strict redaction pass', () => {
  it.each(['bgrun_', 'mcp_', 'bgpoll_', 'taskpoll_'])('keeps a %s id unchanged and still redacts an ordinary field', (prefix) => {
    const id = `${prefix}${HEX16}`
    const result = redactStoredRecord({ id, output: `line ${SECRET_SHAPED}` }, RECORD_STRUCTURAL, STRICT_CONFIG)
    expect(result).not.toBeNull()
    const parsed = JSON.parse(result?.text ?? '{}') as { id?: unknown; output?: unknown }
    expect(parsed.id).toBe(id)
    expect(String(parsed.output)).not.toContain(SECRET_SHAPED)
  })
})
