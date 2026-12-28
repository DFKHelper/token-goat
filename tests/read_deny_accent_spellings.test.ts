// Read deny rules compare a composed and a decomposed accent as one name where the filesystem does (macOS) and as two names where it does not.
import { describe, expect, it } from 'vitest'

import { findReadDeny } from '../src/read_deny.js'
import type { PermissionSnapshot } from '../src/rewrite_permission.js'

// HAND-DERIVED: U+00E9 against `e` plus U+0301 are the two Unicode spellings of one accent; APFS and HFS+ treat them as one name, ext4 and NTFS as two.
const NFC = 'caf\u00e9'
const NFD = 'cafe\u0301'

const snapshot = (content: string): PermissionSnapshot => ({
  allow: [],
  deny: [{ raw: `Read(${content})`, tool: 'Read', content, trustedAllow: false, source: '/p/.claude/settings.json' }],
  ask: [],
  blockReadsOutside: false,
  permissionHooks: false,
})
const hit = (rule: string, target: string, platform: NodeJS.Platform): unknown => findReadDeny(snapshot(rule), [target], '/p', '/home/u', [], platform)

describe('read deny rules and accent spellings', () => {
  it('darwin: a decomposed rule denies the composed path, and the other way round', () => {
    expect(hit(`${NFD}.txt`, `/p/${NFC}.txt`, 'darwin')).not.toBeNull()
    expect(hit(`${NFC}.txt`, `/p/${NFD}.txt`, 'darwin')).not.toBeNull()
  })

  it('darwin: the same holds for a rule under the home folder and for a rooted one', () => {
    expect(hit(`~/${NFD}/**`, `/home/u/${NFC}/a.txt`, 'darwin')).not.toBeNull()
    expect(hit(`//p/${NFC}/**`, `/p/${NFD}/a.txt`, 'darwin')).not.toBeNull()
  })

  it.each(['darwin', 'linux', 'win32'] as const)('%s: the same spelling is still denied', (platform) => {
    expect(hit(`${NFC}.txt`, `/p/${NFC}.txt`, platform)).not.toBeNull()
    expect(hit(`${NFD}.txt`, `/p/${NFD}.txt`, platform)).not.toBeNull()
  })

  it('linux: two spellings are two files, so a rule for one does not deny the other (unchanged)', () => {
    expect(hit(`${NFD}.txt`, `/p/${NFC}.txt`, 'linux')).toBeNull()
    expect(hit(`${NFC}.txt`, `/p/${NFD}.txt`, 'linux')).toBeNull()
  })

  it('darwin: an unrelated name is still not denied', () => {
    expect(hit(`${NFC}.txt`, `/p/cafe.txt`, 'darwin')).toBeNull()
  })
})
