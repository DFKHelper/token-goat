// A heading with another number is another section: `Phase 2 results` is not `Phase 1 results`, and insert-section must not write there.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdInsertSection } from '../src/cli_file_ops.js'
import { readSection } from '../src/section_reader.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let dir: string
let spy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sec-num-'))
  spy = spyOnWrite(process.stdout, [])
})

afterEach(() => {
  spy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function insertAfter(file: string, after: string, text: string): void {
  cmdInsertSection(file, { after, contentB64: Buffer.from(text, 'utf8').toString('base64') })
}

describe('a heading is never opened under another number', () => {
  // Provenance: HAND-DERIVED: a file whose only phase heading is `Phase 1 results`, asked for `Phase 2 results`.
  const PHASE = '# Plan\n\n## Phase 1 results\n\nPhase one numbers.\n\n## Appendix\n\nMore.\n'

  it('reads nothing for the other number', () => {
    const file = path.join(dir, 'phase.md')
    fs.writeFileSync(file, PHASE)
    expect(readSection(file, 'Phase 2 results')).toBeNull()
  })

  it('insert-section refuses and leaves the file bytes unchanged', () => {
    const file = path.join(dir, 'phase.md')
    fs.writeFileSync(file, PHASE)
    expect(() => insertAfter(file, 'Phase 2 results', 'ADDED\n')).toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe(PHASE)
  })

  it('still opens the heading by its own number and by a name without a number', () => {
    const file = path.join(dir, 'phase.md')
    fs.writeFileSync(file, PHASE)
    expect(readSection(file, 'Phase 1 results')?.heading).toBe('Phase 1 results')
    expect(readSection(file, 'Phase results')?.heading).toBe('Phase 1 results')
  })

  it('still opens a versioned heading from a spelling that is a true prefix', () => {
    // Provenance: HAND-DERIVED, a changelog-style heading `2.9.39 (2026-12-01)`.
    const file = path.join(dir, 'log.md')
    fs.writeFileSync(file, '# Log\n\n## 2.9.39 (2026-12-01)\n\nbody\n\n## 2.9.38\n\nolder\n')
    expect(readSection(file, '2.9')).toBeNull()
    expect(readSection(file, '2.9.39')?.heading).toBe('2.9.39 (2026-12-01)')
  })

  it('opens the one versioned heading that a shorter version prefix names', () => {
    // Provenance: HAND-DERIVED, a changelog with a single `2.9.39` heading asked for as `2.9`.
    const file = path.join(dir, 'single.md')
    fs.writeFileSync(file, '# Log\n\n## 2.9.39\n\nbody\n\n## Older\n\nolder\n')
    expect(readSection(file, '2.9')?.heading).toBe('2.9.39')
  })

  it('does not open one version for another that shares its leading digits', () => {
    // Provenance: HAND-DERIVED, a changelog with only `2.9.39` asked for as `2.9.38 notes`.
    const file = path.join(dir, 'other.md')
    fs.writeFileSync(file, '# Log\n\n## 2.9.39 notes\n\nbody\n')
    expect(readSection(file, '2.9.38 notes')).toBeNull()
  })

  it('still opens a heading that shares one of the numbers asked for', () => {
    // Provenance: HAND-DERIVED, a heading naming step 3 asked for as `Step 2 of 3 overview`: the number 3 is shared.
    const file = path.join(dir, 'step.md')
    fs.writeFileSync(file, '# Guide\n\n## Step 3 overview\n\nbody\n')
    expect(readSection(file, 'Step 2 of 3 overview')?.heading).toBe('Step 3 overview')
  })
})
