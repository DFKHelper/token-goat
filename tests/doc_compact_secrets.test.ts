import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { fingerprintContent } from '../src/fingerprint.js'
import { buildExtractiveCompact, compactPathFor, isCompactFresh, markCompactStale, readCompactBody, writeCompact } from '../src/doc_compact.js'
import { cmdCompactDoc } from '../src/config_commands.js'

// Provenance: HAND-DERIVED. The token is made up in the shape of a GitHub personal access token (ghp_ plus 36 characters), and the legacy header is the one the previous writeCompact printed, kept as a literal.
const TOKEN = 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
const PEM_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'

describe('doc-compact sidecars hold no secret and stamp the bytes that were read', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc_compact_secrets_'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('writeCompact stores a body without a secret in plain text', () => {
    const src = path.join(dir, 'a.md')
    fs.writeFileSync(src, '# T\nbody\n')
    const compactPath = path.join(dir, 'a.compact.md')
    writeCompact(compactPath, src, `# T\ntoken ${TOKEN}\n`)
    expect(fs.readFileSync(compactPath, 'utf-8')).not.toContain(TOKEN)
  })

  it('compact-doc hides a key block before the cut, so a cut inside the block leaks nothing', () => {
    const src = path.join(dir, 'b.md')
    const lines = ['# Keys', '-----BEGIN RSA PRIVATE KEY-----', PEM_BODY, 'second body line', '-----END RSA PRIVATE KEY-----', '']
    fs.writeFileSync(src, lines.join('\n'))
    cmdCompactDoc({ filePath: src, sentences: '2', force: true })
    const stored = fs.readFileSync(compactPathFor(src), 'utf-8')
    expect(stored).toContain('# Keys')
    expect(stored).not.toContain(PEM_BODY)
  })

  it('a body cut from unredacted text would leak, which is why the cut comes second', () => {
    const cut = buildExtractiveCompact(['# Keys', '-----BEGIN RSA PRIVATE KEY-----', PEM_BODY, 'x', '-----END RSA PRIVATE KEY-----'].join('\n'), 2)
    expect(cut).toContain(PEM_BODY)
  })

  it('stamps the bytes that were read, so a save after the read leaves the sidecar stale', () => {
    const src = path.join(dir, 'c.md')
    fs.writeFileSync(src, 'old text')
    const readBytes = fs.readFileSync(src)
    fs.writeFileSync(src, 'new text saved after the read')
    const compactPath = path.join(dir, 'c.compact.md')
    writeCompact(compactPath, src, 'body', undefined, readBytes)
    expect(isCompactFresh(compactPath, src)).toBe(false)
    fs.writeFileSync(src, 'old text')
    expect(isCompactFresh(compactPath, src)).toBe(true)
  })

  it('never serves an extract an older version stored, and removes it when met', () => {
    const src = path.join(dir, 'd.md')
    fs.writeFileSync(src, 'text')
    const compactPath = path.join(dir, 'd.compact.md')
    const legacyHeader = `<!-- token-goat doc-compact source-hash:${fingerprintContent(fs.readFileSync(src))} source:d.md -->\n`
    fs.writeFileSync(compactPath, `${legacyHeader}# T\ntoken ${TOKEN}\n`)
    expect(readCompactBody(compactPath)).toBeNull()
    expect(isCompactFresh(compactPath, src)).toBe(false)
    expect(fs.existsSync(compactPath)).toBe(false)
  })

  it('removes an older extract when it is marked stale instead of keeping its body', () => {
    const src = path.join(dir, 'e.md')
    fs.writeFileSync(src, 'text')
    const compactPath = path.join(dir, 'e.compact.md')
    fs.writeFileSync(compactPath, `<!-- token-goat doc-compact source-hash:abc123 source:e.md -->\ntoken ${TOKEN}\n`)
    markCompactStale(compactPath)
    expect(fs.existsSync(compactPath)).toBe(false)
  })
})
