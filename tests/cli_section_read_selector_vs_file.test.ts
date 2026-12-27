import { afterAll, describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { BUNDLE } from './helpers/bundle.js'

// HAND-DERIVED: the folder holds README.md with a "License" heading, a source file with a function of that name, and files named LICENSE and License; the expected output is what those fixtures hold, written out by hand.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-selector-file-'))
fs.writeFileSync(path.join(DIR, 'README.md'), '# Title\n\nintro line\n\n## License\n\nMIT terms here.\n')
fs.writeFileSync(path.join(DIR, 'LICENSE'), 'full license text\n')
fs.writeFileSync(path.join(DIR, 'License'), 'second license file\n')
fs.writeFileSync(path.join(DIR, 'app.ts'), 'export function License(): string {\n  return "symbol body marker"\n}\n\nexport function other(): number {\n  return 1\n}\n')
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }))

const tg = (...args: string[]) => spawnSync(process.execPath, [BUNDLE, ...args], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })

describe('a heading or symbol that is also a file name in the folder', () => {
  it('section reads the heading, not a second file', () => {
    const r = tg('section', 'README.md', 'License')
    expect(r.stderr.toString()).not.toContain('Invalid section spec')
    expect(r.stdout.toString()).toContain('MIT terms here.')
    expect(r.status).toBe(0)
  })

  it('section reads a lower-case heading although LICENSE exists', () => {
    const r = tg('section', 'README.md', 'license')
    expect(r.stdout.toString()).toContain('MIT terms here.')
    expect(r.status).toBe(0)
  })

  it('read takes the symbol when the first file has it, although a file of that exact name exists', () => {
    const r = tg('read', 'app.ts', 'License')
    expect(r.stdout.toString()).toContain('symbol body marker')
    expect(r.stdout.toString()).not.toContain('function other')
    expect(r.stdout.toString()).not.toContain('Note:')
    expect(r.status).toBe(0)
  })

  it('read keeps reading the first file whole, with a note, when a file of that exact name exists and the first file has no such symbol', () => {
    const r = tg('read', 'app.ts', 'LICENSE')
    expect(r.stdout.toString()).toContain('function other')
    expect(r.stdout.toString()).toContain('extra spec argument ignored')
  })

  it('read does not take a differently-cased directory entry as a second file', () => {
    const r = tg('read', 'app.ts', 'license')
    expect(r.stdout.toString()).not.toContain('extra spec argument ignored')
    expect(r.stdout.toString()).not.toContain('function other')
  })
})
