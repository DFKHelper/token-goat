/** A project excluded with `worker.blocked_roots` is not indexed on purpose any more, so session start must not say it is, and must say so again once the exclusion goes. Provenance: HAND-DERIVED from the documented meaning of the setting (src/config_commands.ts `project exclude`: the folder and everything under it stays out of the index); nothing here reads a producer's output. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { invalidateConfigCache, loadPersistedConfig, saveConfig } from '../src/config.js'
import { closeAllDbs } from '../src/db.js'
import { isIndexedRoot, recordIndexedRoot } from '../src/indexed_roots.js'
import { tempDir } from './helpers/temp-config.js'

let restore: (() => void) | null = null

afterEach(() => {
  closeAllDbs()
  restore?.()
  restore = null
})

function setExcluded(roots: string[]): void {
  const cfg = loadPersistedConfig()
  if (restore === null) {
    const before = cfg.worker.blocked_roots
    restore = () => {
      const back = loadPersistedConfig()
      back.worker.blocked_roots = before
      saveConfig(back)
      invalidateConfigCache()
    }
  }
  cfg.worker.blocked_roots = roots
  saveConfig(cfg)
  invalidateConfigCache()
}

describe('isIndexedRoot and exclusions', () => {
  it('answers false for an excluded root, and true again once the exclusion is removed', () => {
    const dir = tempDir()
    const dbPath = path.join(tempDir(), 'global.db')
    recordIndexedRoot(dir, dbPath)
    expect(isIndexedRoot(dir, dbPath), 'calibration: the root is recorded').toBe(true)

    setExcluded([dir])
    expect(isIndexedRoot(dir, dbPath)).toBe(false)

    setExcluded([])
    expect(isIndexedRoot(dir, dbPath)).toBe(true)
  })

  it('answers false when a parent folder of the project is excluded', () => {
    const parent = tempDir()
    const dir = path.join(parent, 'child')
    fs.mkdirSync(dir)
    const dbPath = path.join(tempDir(), 'global.db')
    recordIndexedRoot(dir, dbPath)

    setExcluded([parent])

    expect(isIndexedRoot(dir, dbPath)).toBe(false)
  })

  it('stays true when only a subfolder of the project is excluded', () => {
    const dir = tempDir()
    const dbPath = path.join(tempDir(), 'global.db')
    recordIndexedRoot(dir, dbPath)

    setExcluded([path.join(dir, 'vendor')])

    expect(isIndexedRoot(dir, dbPath)).toBe(true)
  })

  it('takes the exclusion list from the caller when it is given, without reading the settings', () => {
    const dir = tempDir()
    const dbPath = path.join(tempDir(), 'global.db')
    recordIndexedRoot(dir, dbPath)

    expect(isIndexedRoot(dir, dbPath, [dir])).toBe(false)
    expect(isIndexedRoot(dir, dbPath, [])).toBe(true)
  })
})
