// FORMAT-DERIVED: argv at src/worker_lifecycle.ts:749 and src/hook_client.ts:143; Windows quoting.
import { describe, expect, it } from 'vitest'

import type { ProcessInfo } from '../src/cli_doctor_process.js'
import { checkResidentRows, type ResidentRowInput, type ResidentTable } from '../src/stray_residents.js'
import type { DoctorResult } from '../src/doctor_result.js'
import { queryProcessRssBytes, residentLauncherOf } from '../src/resident_process.js'

const INSTALL = '0123456789abcdef0123456789abcdef'
const OTHER = 'fedcba9876543210fedcba9876543210'
const NOW = Date.parse('2026-12-16T03:00:00Z')
const HOUR = 3_600_000
const NODE = '"C:\\Program Files\\nodejs\\node.exe"'
const WORKER_LAUNCHER = 'C:\\tg\\dist\\token-goat.mjs'
const WORKER_CMD = `${NODE} "${WORKER_LAUNCHER}" --worker-daemon --install-id ${INSTALL} --data-dir C:\\data`
const HOOK_CMD = `${NODE} "C:\\tg\\old\\token-goat.mjs" hook-server run --slot 0 --install-id ${INSTALL} --data-dir C:\\data`

function row(pid: number, commandLine: string, ageMs = 2 * HOUR): ProcessInfo {
  return { processId: pid, parentProcessId: 1, name: 'node.exe', commandLine, startTime: new Date(NOW - ageMs).toISOString() }
}

function input(table: ResidentTable, over: Partial<ResidentRowInput> = {}): ResidentRowInput {
  return {
    table,
    install: { status: 'ok', id: INSTALL },
    nowMs: NOW,
    maxLifetimeMs: 24 * HOUR,
    maxRssBytes: 1024 ** 3,
    rssOf: () => 200 * 1024 * 1024,
    bundleExists: () => true,
    ...over,
  }
}

function rowNamed(name: string, table: ResidentTable, over?: Partial<ResidentRowInput>): DoctorResult {
  const found = checkResidentRows(input(table, over)).find((r) => r.name === name)
  if (found === undefined) throw new Error(`no ${name} row`)
  return found
}

const workerRow = (table: ResidentTable, over?: Partial<ResidentRowInput>): DoctorResult => rowNamed('Worker limits', table, over)
const hookRow = (table: ResidentTable, over?: Partial<ResidentRowInput>): DoctorResult => rowNamed('Hook server residents', table, over)

describe('doctor resident rows', () => {
  it('warns when the worker is older than TG_WORKER_MAX_LIFETIME_MS, naming its pid and age', () => {
    const r = workerRow([row(7, WORKER_CMD, 25 * HOUR)])
    expect(r.status).toBe('warn')
    expect(r.message).toContain('pid 7, age 1d')
    expect(r.message).toContain('past TG_WORKER_MAX_LIFETIME_MS')
  })

  it('warns when the worker is past TG_WORKER_MAX_RSS_BYTES', () => {
    const r = workerRow([row(7, WORKER_CMD, HOUR)], { rssOf: () => 2 * 1024 ** 3 })
    expect(r.status).toBe('warn')
    expect(r.message).toContain('past TG_WORKER_MAX_RSS_BYTES')
  })

  it('reports a worker within both limits as ok', () => {
    const r = workerRow([row(7, WORKER_CMD, HOUR)])
    expect(r.status).toBe('ok')
    expect(r.message).toContain('within both limits')
  })

  it("does not count another install's worker", () => {
    const r = workerRow([row(7, WORKER_CMD.replace(INSTALL, OTHER), 25 * HOUR)])
    expect(r).toEqual({ name: 'Worker limits', status: 'ok', message: 'no worker of this install is running' })
  })

  it('names an id-less worker as not judged and never counts it as ours', () => {
    const idless = `${NODE} "${WORKER_LAUNCHER}" --worker-daemon --claim-worker`
    const r = workerRow([row(8, idless, 25 * HOUR)])
    expect(r.status).toBe('warn')
    expect(r.message).toMatch(/^unknown: cannot confirm that no worker of this install is running; 1 process not judged \(pid 8\)/)
  })

  it('names a process whose command line is hidden as not judged', () => {
    const r = workerRow([row(9, '')])
    expect(r.message).toContain('1 process not judged (pid 9)')
  })

  it('warns that no worker is confirmed when a hidden node process could be one', () => {
    const r = workerRow([row(9, '')])
    expect(r.status).toBe('warn')
    expect(r.message).toMatch(/^unknown: cannot confirm that no worker of this install is running; 1 process not judged \(pid 9\)/)
  })

  it('warns on the hook row too for a hidden node process, since it could be a hook server', () => {
    const r = hookRow([row(9, '')])
    expect(r.status).toBe('warn')
    expect(r.message).toMatch(/^unknown: cannot confirm that no hook server of this install is running; 1 process not judged \(pid 9\)/)
  })

  it('leaves the hook row ok for an id-less worker, which cannot be a hook server', () => {
    const idless = `${NODE} "${WORKER_LAUNCHER}" --worker-daemon --claim-worker`
    const r = hookRow([row(8, idless, 25 * HOUR)])
    expect(r.status).toBe('ok')
    expect(r.message).toContain('none running; 1 process not judged (pid 8)')
  })

  it('warns on the worker row when a judged worker is within limits but an id-less worker is unjudged', () => {
    const idless = `${NODE} "${WORKER_LAUNCHER}" --worker-daemon --claim-worker`
    const r = workerRow([row(7, WORKER_CMD, HOUR), row(8, idless, HOUR)])
    expect(r.status).toBe('warn')
    expect(r.message).toContain('pid 7, age 1h')
    expect(r.message).toContain('1 process not judged (pid 8)')
  })

  it('warns on the hook row when a judged hook server is fine but an id-less hook server is unjudged', () => {
    const idlessHook = HOOK_CMD.replace(` --install-id ${INSTALL}`, '')
    const r = hookRow([row(21, HOOK_CMD, HOUR), row(22, idlessHook, HOUR)])
    expect(r.status).toBe('warn')
    expect(r.message).toContain('pid 21, age 1h')
    expect(r.message).toContain('1 process not judged (pid 22)')
  })

  it('reads a system process with an empty command line as no resident, not as unjudged', () => {
    const system: ProcessInfo = { processId: 4, parentProcessId: 0, name: 'System', commandLine: '' }
    expect(workerRow([system])).toEqual({ name: 'Worker limits', status: 'ok', message: 'no worker of this install is running' })
    expect(hookRow([system])).toEqual({ name: 'Hook server residents', status: 'ok', message: 'none running' })
  })

  it('reads an unreadable process list as unknown, never as none', () => {
    for (const r of checkResidentRows(input({ reason: 'PowerShell timed out' }))) {
      expect(r.status).toBe('warn')
      expect(r.message).toMatch(/^unknown: the process list could not be read \(PowerShell timed out\)/)
    }
  })

  it('reads an empty process list as unknown, never as none', () => {
    const r = workerRow([])
    expect(r.status).toBe('warn')
    expect(r.message).toMatch(/^unknown: the process list came back empty/)
  })

  it('reports --fast as not checked rather than as none', () => {
    for (const r of checkResidentRows(input('skipped'))) {
      expect(r.status).toBe('ok')
      expect(r.message).toContain('not checked in --fast mode')
    }
  })

  it('warns on a hook server whose bundle file is gone and describes each server', () => {
    const goneBundle = 'C:\\tg\\gone\\token-goat.mjs'
    const gone = HOOK_CMD.replace('C:\\tg\\old\\token-goat.mjs', goneBundle)
    const r = hookRow([row(20, gone, HOUR), row(21, HOOK_CMD, 2 * HOUR)], { bundleExists: (b) => b !== goneBundle })
    expect(r.status).toBe('warn')
    expect(r.message).toContain(`pid 20, age 1h, bundle ${goneBundle} (bundle file gone: stale)`)
    expect(r.message).toContain('pid 21, age 2h, bundle C:\\tg\\old\\token-goat.mjs')
    expect(r.message.split('bundle file gone').length).toBe(2)
  })

  it('reports a hook server whose bundle is present as ok', () => {
    const r = hookRow([row(21, HOOK_CMD, 2 * HOUR)])
    expect(r.status).toBe('ok')
    expect(r.message).toContain('pid 21, age 2h, bundle C:\\tg\\old\\token-goat.mjs')
  })

  it('parses the quoted launcher and rejects lines that are not residents', () => {
    expect(residentLauncherOf(WORKER_CMD)).toEqual({ launcher: WORKER_LAUNCHER, kind: 'worker' })
    expect(residentLauncherOf('sh -c "node x --worker-daemon"')).toBeNull()
    expect(residentLauncherOf('grep -- --worker-daemon')).toBeNull()
  })

  it('reads the resident set size of a live process in bytes', () => {
    const rss = queryProcessRssBytes(process.pid)
    expect(rss).not.toBeNull()
    expect(rss).toBeGreaterThan(1_000_000)
    expect(rss).toBeLessThan(64 * 1024 ** 3)
  })
})
