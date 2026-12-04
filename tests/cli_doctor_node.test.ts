import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { checkNodeSecurityFixes, NODE_OCTOBER_2026_ADVISORY } from '../src/cli_doctor_security.js'
import { runDoctor } from '../src/cli_doctor.js'

// HAND-DERIVED from the Node.js advisory https://nodejs.org/en/blog/vulnerability/october-2026-security-releases (2026-10-21): patched releases are 22.23.4, 24.22.1 and 26.12.1; Node 20 and 25 are end of life. Each row sits one patch below or exactly on a fixed release; none was captured from a running Node.
const WARNS: ReadonlyArray<[string, string]> = [
  ['22.23.3', '22.23.4'],
  ['22.16.0', '22.23.4'],
  ['22.22.9', '22.23.4'],
  ['24.22.0', '24.22.1'],
  ['24.12.0', '24.22.1'],
  ['26.12.0', '26.12.1'],
  ['26.0.0', '26.12.1'],
]
const CLEAN = ['22.23.4', '22.24.0', '22.99.0', '24.22.1', '24.23.0', '26.12.1', '26.13.0', '27.0.0']
const END_OF_LIFE = ['20.19.0', '25.0.0', '25.9.9', '23.11.0', '18.20.0']

describe('doctor Node security fixes check', () => {
  it.each(WARNS)('warns on %s and names the target %s and the advisory', (version, target) => {
    const result = checkNodeSecurityFixes(version)
    expect(result.status, `Node ${version}`).toBe('warn')
    expect(result.message).toContain(`upgrade to ${target} or later`)
    expect(result.message).toContain(NODE_OCTOBER_2026_ADVISORY)
  })

  it.each(CLEAN)('is clean on %s', (version) => {
    expect(checkNodeSecurityFixes(version).status, `Node ${version}`).toBe('ok')
  })

  it.each(END_OF_LIFE)('warns that %s is on an end-of-life line', (version) => {
    const result = checkNodeSecurityFixes(version)
    expect(result.status, `Node ${version}`).toBe('warn')
    expect(result.message).toContain('end-of-life')
    expect(result.message).toContain('22.23.4, 24.22.1 or 26.12.1')
    expect(result.message).toContain(NODE_OCTOBER_2026_ADVISORY)
  })

  it('warns instead of passing when the version cannot be read', () => {
    expect(checkNodeSecurityFixes('not-a-version').status).toBe('warn')
  })

  it('reads the running Node by default, and runDoctor carries the row', async () => {
    expect(checkNodeSecurityFixes()).toEqual(checkNodeSecurityFixes(process.versions.node))
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-node-'))
    try {
      const names = (await runDoctor(tempDir, path.join(tempDir, 'config.toml'), tempDir, [])).map((r) => r.name)
      expect(names).toContain('Node security fixes')
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
