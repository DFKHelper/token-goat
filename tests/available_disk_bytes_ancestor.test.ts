import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { availableDiskBytes } from '../src/index_reclaim.js'

// HAND-DERIVED: the fixture is a temp tree built here; the expectations follow from the path shapes, not from the implementation.
describe('availableDiskBytes on a folder that does not exist yet', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-disk-ancestor-'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('reports free bytes for a data folder two levels below an existing folder', () => {
    const dataDir = path.join(root, 'a', 'b')
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false)
    const free = availableDiskBytes(dataDir)
    expect(typeof free).toBe('number')
    expect(free).toBeGreaterThan(0)
  })

  it('still reports free bytes for an existing folder', () => {
    const free = availableDiskBytes(root)
    expect(typeof free).toBe('number')
    expect(free).toBeGreaterThan(0)
  })

  it('reports nothing when the parent of the path is a file', () => {
    const file = path.join(root, 'plain-file')
    fs.writeFileSync(file, 'x')
    expect(availableDiskBytes(path.join(file, 'child'))).toBeNull()
  })
})
