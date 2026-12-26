import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { _resetDataDirCacheForTesting, dataDir } from '../src/constants.js'
import { closeAllDbs, getDb, SCHEMA_VERSION } from '../src/db.js'
import Database from '../src/sqlite_driver.js'

/** The checkout the bundle under test runs from: a linked worktree holds a `.git` file, a main checkout a `.git` directory. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNS_FROM_LINKED_WORKTREE = fs.statSync(path.join(REPO_ROOT, '.git')).isFile()

const ENV_KEYS = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'TOKEN_GOAT_DATA_DIR'] as const
const saved: Record<string, string | undefined> = {}
const scratch: string[] = []

function scratchDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-linked-raise-'))
  scratch.push(dir)
  return dir
}

/** Point the home folder and the platform data folder at one scratch home, so the data folder is the default one for it. */
function useDefaultDataFolderUnder(home: string): void {
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['LOCALAPPDATA'] = path.join(home, 'AppData', 'Local')
  process.env['XDG_DATA_HOME'] = path.join(home, '.local', 'share')
  delete process.env['TOKEN_GOAT_DATA_DIR']
  _resetDataDirCacheForTesting()
}

/** An index written by an older build: one table and a stored schema version. */
function writeOldIndex(file: string, version: number): void {
  const conn = new Database(file)
  conn.exec('CREATE TABLE legacy_marker (x INTEGER)')
  conn.pragma(`user_version = ${version}`)
  conn.close()
}

function storedVersion(file: string): number {
  const conn = new Database(file, { readonly: true })
  try {
    return Number(conn.pragma('user_version', { simple: true }))
  } finally {
    conn.close()
  }
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key]
})

afterEach(() => {
  closeAllDbs()
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  _resetDataDirCacheForTesting()
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('a build from a linked worktree and the default index', () => {
  it('leaves an index in the default data folder at its version when this build runs from a linked worktree', () => {
    useDefaultDataFolderUnder(scratchDir())
    fs.mkdirSync(dataDir(), { recursive: true })
    const file = path.join(dataDir(), 'default-index.db')
    writeOldIndex(file, SCHEMA_VERSION - 1)

    if (RUNS_FROM_LINKED_WORKTREE) {
      let message = ''
      try {
        getDb(file)
      } catch (e) {
        message = e instanceof Error ? e.message : String(e)
      }
      expect(message).toContain('linked worktree')
      expect(message).not.toContain('\n')
      expect(storedVersion(file)).toBe(SCHEMA_VERSION - 1)
    } else {
      getDb(file)
      expect(storedVersion(file)).toBe(SCHEMA_VERSION)
    }
  })

  it('still raises an index that lives outside the default data folder', () => {
    useDefaultDataFolderUnder(scratchDir())
    const elsewhere = scratchDir()
    const file = path.join(elsewhere, 'named-index.db')
    writeOldIndex(file, SCHEMA_VERSION - 1)

    getDb(file)
    expect(storedVersion(file)).toBe(SCHEMA_VERSION)
  })

  it('still creates a fresh index in the default data folder', () => {
    useDefaultDataFolderUnder(scratchDir())
    fs.mkdirSync(dataDir(), { recursive: true })
    const file = path.join(dataDir(), 'fresh-index.db')

    getDb(file, { create: true })
    expect(storedVersion(file)).toBe(SCHEMA_VERSION)
  })
})
