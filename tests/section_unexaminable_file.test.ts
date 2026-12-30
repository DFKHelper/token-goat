/** `section FILE::Heading` on a file whose status cannot be read (access denied, or busy) says the file could not be read; it does not end in a stack trace. Provenance: FORMAT-DERIVED from the Node documentation of fs.statSync, which with throwIfNoEntry false still throws every error but a missing entry (https://nodejs.org/api/fs.html#fsstatsyncpath-options); the EACCES error is built here with the code that call raises. The document is invented. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const deniedPath = vi.hoisted(() => ({ value: '' }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    if (deniedPath.value !== '' && String(p).toLowerCase() === deniedPath.value) {
      throw Object.assign(new Error(`EACCES: permission denied, stat '${String(p)}'`), { code: 'EACCES' })
    }
    return (actual.statSync as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof actual.statSync
  return { ...actual, statSync, default: { ...actual, statSync } }
})

const { runSection } = await import('../src/read_section.js')

let dir: string
let target: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-section-stat-'))
  target = path.join(dir, 'empty.md')
  fs.writeFileSync(target, 'no headings here\n')
})

afterEach(() => {
  deniedPath.value = ''
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('a file whose status cannot be read', () => {
  it('is reported as unreadable, not thrown', () => {
    deniedPath.value = target.toLowerCase()
    const r = runSection({ spec: 'empty.md::Anything', projectRoot: dir, suppressStat: true })
    expect(r.code).toBe(1)
    expect(r.text).toContain('could not be read')
    expect(r.text).not.toContain('has no headings')
  })

  it('a readable file with no headings still says it has none', () => {
    const r = runSection({ spec: 'empty.md::Anything', projectRoot: dir, suppressStat: true })
    expect(r.text).toContain('has no headings')
  })
})
