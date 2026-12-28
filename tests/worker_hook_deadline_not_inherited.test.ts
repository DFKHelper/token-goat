// Provenance: CAPTURE of the owner's PC on 2026-12-27 (a worker started inside a hook inherited TOKEN_GOAT_HOOK_DEADLINE_AT, indexVerdict answered unknown for every file, the index stayed stale); HAND-DERIVED env tables.
import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import Database from '../src/sqlite_driver.js'
import { BUNDLE, makeBundleProject } from './helpers/bundle.js'
import { TEST_WORKER_IDLE_EXIT_MS } from './setup/resident-backstop.js'

const children: ChildProcess[] = []
const roots: string[] = []

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.pid === undefined || child.exitCode !== null) continue
    try {
      process.kill(child.pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('an unknown read-rule verdict in the worker is named once per project', () => {
  it('logs the reason, not only a transient failure, and only the first time', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unknown-verdict-'))
    roots.push(root)
    const dataDir = path.join(root, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    const first = path.join(root, 'proj', 'one.ts')
    const second = path.join(root, 'proj', 'two.ts')
    fs.mkdirSync(path.dirname(first), { recursive: true })
    fs.writeFileSync(first, 'export const one = 1\n')
    fs.writeFileSync(second, 'export const two = 2\n')
    const saved = process.env['TOKEN_GOAT_HOOK_DEADLINE_AT']
    process.env['TOKEN_GOAT_HOOK_DEADLINE_AT'] = '1000'
    try {
      const { makeIndexer } = await import('../src/worker.js')
      const index = makeIndexer(path.join(dataDir, 'global.db'))
      expect(typeof index(first, 'a'.repeat(64)), 'the indexer gives the file up for a retry').toBe('symbol')
      expect(typeof index(second, 'b'.repeat(64))).toBe('symbol')
    } finally {
      closeAllDbs()
      if (saved === undefined) delete process.env['TOKEN_GOAT_HOOK_DEADLINE_AT']
      else process.env['TOKEN_GOAT_HOOK_DEADLINE_AT'] = saved
    }
    const log = fs.readFileSync(path.join(dataDir, 'worker-errors.log'), 'utf8')
    expect(log.match(/read-rule check could not run/g)?.length).toBe(1)
  })
})

describe('a resident never keeps the hook deadline it was started under', () => {
  it('a daemon started with a deadline long past still indexes a queued file', async () => {
    const fixture = makeBundleProject('tg-deadline-', os.tmpdir())
    roots.push(fixture.root)
    const dataDir = path.join(fixture.root, 'worker-data')
    fs.mkdirSync(path.join(dataDir, 'queue'), { recursive: true })
    const source = path.join(fixture.project, 'deadline_probe.ts')
    fs.writeFileSync(source, 'export function deadlineProbeSymbol() { return 1 }\n')
    fs.writeFileSync(path.join(dataDir, 'queue', 'dirty.txt'), `${source.replace(/\\/g, '/')}\n`)
    const env: NodeJS.ProcessEnv = {
      ...fixture.env,
      TOKEN_GOAT_DATA_DIR: dataDir,
      TG_WORKER_DATA_DIR: dataDir,
      TG_WORKER_POLL_MS: '100',
      TG_WORKER_IDLE_EXIT_MS: String(TEST_WORKER_IDLE_EXIT_MS),
      TOKEN_GOAT_HOOK_DEADLINE_AT: '1000',
    }
    delete env['TOKEN_GOAT_NO_WORKER_SPAWN']
    // owner: this test, which kills it in afterEach; the idle exit backstops a killed run.
    const child = spawn(process.execPath, [BUNDLE, '--worker-daemon', '--data-dir', dataDir], { cwd: fixture.project, env, stdio: 'ignore', windowsHide: true })
    children.push(child)
    const dbPath = path.join(dataDir, 'global.db')
    const has = (): boolean => {
      if (!fs.existsSync(dbPath)) return false
      const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 })
      try {
        return db.prepare('SELECT name FROM symbols WHERE name = ?').get('deadlineProbeSymbol') !== undefined
      } catch {
        return false
      } finally {
        db.close()
      }
    }
    // A hang backstop only: a daemon that never indexes the file fails on the assertion below.
    const limit = Date.now() + 60_000
    while (!has() && Date.now() < limit && child.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(has(), 'the daemon indexed the queued file although the hook deadline it inherited is long past').toBe(true)
  }, 90_000)
})
