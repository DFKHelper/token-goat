import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  computeFailureDelta,
  extractFailures,
  failureSignatures,
  formatFailureDeltaJson,
  formatFailureDeltaText,
  formatFailuresJson,
  maskSignature,
} from '../src/failures.js'
import { failuresStatePath, loadFailureSnapshot, saveFailureSnapshot } from '../src/failures_state.js'

// Provenance: HAND-DERIVED. The pytest failure header shape (`____ name ____`) is pytest's own report layout; the secret is a made-up GitHub-token-shaped string, which src/secret_redact.ts masks.
const SECRET_A = `ghp_${'a'.repeat(36)}`
const SECRET_B = `ghp_${'b'.repeat(36)}`

function pytestRun(secret: string): string {
  return ['=================================== FAILURES ===================================', `________ test_login[${secret}] ________`, `    assert token == "${secret}"`, 'E   AssertionError', '=========================== short test summary info ============================', `FAILED tests/test_a.py::test_login[${secret}] - AssertionError`, '============================== 1 failed in 0.10s ==============================', ''].join('\n')
}

describe('failures output hides secrets in every form', () => {
  it('--json masks the name and body like the text form', () => {
    const json = formatFailuresJson(extractFailures(pytestRun(SECRET_A)))
    expect(json).not.toContain(SECRET_A)
    expect(JSON.parse(json).failures.length).toBe(1)
  })

  it('signatures, the delta (both forms) and the saved snapshot carry no secret, yet two secrets stay two failures', () => {
    const sigA = failureSignatures(extractFailures(pytestRun(SECRET_A)))
    const sigB = failureSignatures(extractFailures(pytestRun(SECRET_B)))
    expect(sigA.join('\n')).not.toContain(SECRET_A)
    expect(sigA).not.toEqual(sigB)
    const delta = computeFailureDelta(sigA, sigB)
    expect(delta.newlyFailing).toEqual(sigB)
    expect(delta.newlyFixed).toEqual(sigA)
    expect(formatFailureDeltaJson(delta, 'pytest')).not.toContain(SECRET_B)
    expect(formatFailureDeltaText(delta, 'pytest')).not.toContain(SECRET_B)
    const hash = `fsm${Math.random().toString(36).slice(2, 10)}`
    saveFailureSnapshot(hash, 'k', { signatures: sigA, runner: 'pytest', storedAt: 1 })
    expect(fs.readFileSync(failuresStatePath(hash, 'k'), 'utf-8')).not.toContain(SECRET_A)
  })

  it('a snapshot saved before the masking is masked when read back and still matches the new signature', () => {
    const hash = `fsm${Math.random().toString(36).slice(2, 10)}`
    const [sig] = failureSignatures(extractFailures(pytestRun(SECRET_A)))
    const rawName = extractFailures(pytestRun(SECRET_A)).blocks[0]!.name.trim()
    fs.mkdirSync(path.dirname(failuresStatePath(hash, 'old')), { recursive: true })
    fs.writeFileSync(failuresStatePath(hash, 'old'), JSON.stringify({ signatures: [rawName], runner: 'pytest', storedAt: 1 }))
    const loaded = loadFailureSnapshot(hash, 'old')
    expect(loaded?.signatures.join('\n')).not.toContain(SECRET_A)
    expect(loaded?.signatures).toEqual([maskSignature(rawName)])
    const delta = computeFailureDelta(loaded!.signatures, [sig!])
    expect(delta.newlyFailing).toEqual([])
    expect(delta.newlyFixed).toEqual([])
    expect(delta.stillFailing).toEqual([sig])
  })
})
