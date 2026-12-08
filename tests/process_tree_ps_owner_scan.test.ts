import { describe, expect, it } from 'vitest'
import { psCarrierPids } from '../src/process_tree.js'
import { OWNER_TOKEN_VAR } from '../src/resident_process.js'

// Provenance: FORMAT-DERIVED from the ps(1) -E option (env printed after argv); man page not re-read this run.

const SIBLING = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const MARK = '5e7f9a1b-2c3d-4e5f-8a6b-7c8d9e0f1a2b'
const OTHER = 'ffffffff-0000-4000-8000-000000000000'
const env = (chain: string): string => `PATH=/usr/bin:/bin ${OWNER_TOKEN_VAR}=${chain} HOME=/Users/tester`

describe('psCarrierPids (macOS ps -E owner scan)', () => {
  it('returns the pid whose owner-token chain holds the token, read from the env ps -E prints', () => {
    const listing = [
      `  4321 sleep 60 ${env(`${SIBLING},${MARK}`)}`,
      `  4322 /usr/bin/true ${env(SIBLING)}`,
      '  4323 node worker.js PATH=/usr/bin:/bin HOME=/Users/tester',
    ].join('\n')
    expect(psCarrierPids(listing, MARK)).toEqual([4321])
  })

  it('returns only the pid carrying the asked token when a sibling row carries another', () => {
    const listing = [`  5001 sleep 60 ${env(OTHER)}`, `  5002 sleep 60 ${env(`${SIBLING},${MARK}`)}`].join('\n')
    expect(psCarrierPids(listing, MARK)).toEqual([5002])
    expect(psCarrierPids(listing, OTHER)).toEqual([5001])
  })

  it('returns no pid when the token is absent, and does not match a prefix of it', () => {
    const listing = `  4321 sleep 60 ${env(`${SIBLING},${MARK}`)}`
    expect(psCarrierPids(listing, OTHER)).toEqual([])
    expect(psCarrierPids(listing, MARK.slice(0, 8))).toEqual([])
  })

  it('skips malformed lines and still returns the carrier beside them', () => {
    const listing = ['', 'PID COMMAND', '  4399', `  4321 sleep 60 ${env(MARK)}`].join('\n')
    expect(psCarrierPids(listing, MARK)).toEqual([4321])
  })
})
