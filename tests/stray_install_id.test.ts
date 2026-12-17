// Provenance: HAND-DERIVED table, pids, start times; FORMAT-DERIVED from isResidentOfInstall's node-line shape.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as DoctorProcessModule from '../src/cli_doctor_process.js'
import type * as ResidentProcessModule from '../src/resident_process.js'
import { describeRetirement, retireStrayResidents } from '../src/stray_residents.js'
import { daemonEntryScript } from '../src/worker_lifecycle.js'

const spies = vi.hoisted(() => ({ table: vi.fn(), terminate: vi.fn((_pid: number, _tree: boolean) => true) }))
vi.mock('../src/cli_doctor_process.js', async (importOriginal) => ({ ...(await importOriginal<typeof DoctorProcessModule>()), readAllProcesses: spies.table }))
vi.mock('../src/resident_process.js', async (importOriginal) => ({ ...(await importOriginal<typeof ResidentProcessModule>()), terminateProcessTree: spies.terminate }))

const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const OTHER = 'ffffffffffffffffffffffffffffffff'
const [STRAY, HIDDEN_LINE, FOREIGN, PREFIX] = [4_200_041, 4_200_043, 4_200_044, 4_200_045]
const entry = daemonEntryScript()
const line = (id: string): string => `node ${entry} --worker-daemon --install-id ${id}`
const row = (processId: number, commandLine: string, startTime: string | undefined) => ({ processId, parentProcessId: 1, name: 'node', commandLine, startTime })

let lines: Map<number, string>
let starts: Map<number, string | null>
let pidFile: number | null

beforeEach(() => {
  spies.terminate.mockClear()
  lines = new Map<number, string>()
  starts = new Map<number, string | null>()
  pidFile = null
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** Runs the retirement against the table `rows`; a re-read asks the fixture maps. */
async function retire(rows: ReturnType<typeof row>[], opts: { readStart?: (pid: number) => string | null } = {}) {
  spies.table.mockReturnValue(rows)
  for (const r of rows) {
    lines.set(r.processId, r.commandLine)
    if (!starts.has(r.processId)) starts.set(r.processId, r.startTime ?? null)
  }
  return retireStrayResidents({
    kinds: ['worker', 'hook-server'],
    installId: ID,
    queryCommandLine: (pid: number) => (lines.has(pid) ? { status: 'found', commandLine: lines.get(pid) as string } : { status: 'gone' }),
    readStartTime: opts.readStart ?? ((pid: number) => starts.get(pid) ?? null),
    pidFileWorker: () => pidFile,
    deadlineMs: 60_000,
  })
}

describe('stray retirement by install id', () => {
  it('ends a resident whose id, table start time and re-read start time all match', async () => {
    const report = await retire([row(STRAY, line(ID), '2026-11-30T10:00:00.0000000+00:00')])
    expect(spies.terminate.mock.calls.map(([pid]) => pid)).toEqual([STRAY])
    expect(report.retired).toEqual([STRAY])
  })

  it('matches the same install id across bundle paths but leaves an id-less other bundle alone', async () => {
    const crossBundle = `node C:/other/worktree/token-goat.js --worker-daemon --install-id ${ID}`
    const idlessOtherBundle = 'node C:/other/worktree/cli.js --worker-daemon'
    const report = await retire([
      row(STRAY, crossBundle, 'T1'),
      row(FOREIGN, idlessOtherBundle, 'T2'),
    ])
    expect(spies.terminate.mock.calls.map(([pid]) => pid)).toEqual([STRAY])
    expect(report.retired).toEqual([STRAY])
    expect(report.unconfirmed).not.toContain(FOREIGN)
  })

  it('does not signal a pid whose start time changed between the table read and the signal (pid reuse)', async () => {
    const report = await retire([row(STRAY, line(ID), 'T1')], { readStart: () => 'T2' })
    expect(spies.terminate).not.toHaveBeenCalled()
    expect(report.retired).toEqual([])
  })

  it('keeps a pid whose start time cannot be re-read', async () => {
    const report = await retire([row(STRAY, line(ID), 'T1')], { readStart: () => null })
    expect(spies.terminate).not.toHaveBeenCalled()
    expect(report.unconfirmed).toEqual([STRAY])
  })

  it('keeps a pid with no start time in the table', async () => {
    const report = await retire([row(STRAY, line(ID), undefined)])
    expect(spies.terminate).not.toHaveBeenCalled()
    expect(report.unconfirmed).toEqual([STRAY])
  })

  it('keeps the pid-file worker when the pid file names it at signal time', async () => {
    pidFile = STRAY
    await retire([row(STRAY, line(ID), 'T1')])
    expect(spies.terminate).not.toHaveBeenCalled()
  })

  it('never signals another install, a prefix of our id, or our id followed by more hex', async () => {
    const report = await retire([
      row(FOREIGN, line(OTHER), 'T1'),
      row(PREFIX, line(`${ID.slice(0, 16)}${OTHER.slice(16)}`), 'T1'),
      row(STRAY, line(`${ID}0`), 'T1'),
    ])
    expect(spies.terminate).not.toHaveBeenCalled()
    expect(report.retired).toEqual([])
  })

  it('lists a resident with no --install-id as unconfirmed and never signals it', async () => {
    const report = await retire([row(HIDDEN_LINE, `node ${entry} --worker-daemon`, 'T1')])
    expect(spies.terminate).not.toHaveBeenCalled()
    expect(report.unconfirmed).toEqual([HIDDEN_LINE])
  })

  // Provenance: HAND-DERIVED. The stop command: Stop-Process -Id N -Force on Windows, else kill.
  it('tells the upgrade user a resident with no --install-id predates install ids and must be stopped by hand', async () => {
    const hidden = 4_200_046
    const report = await retire([row(HIDDEN_LINE, `node ${entry} --worker-daemon`, 'T1'), row(hidden, '', 'T1')])
    const note = describeRetirement(report) ?? ''
    const command = process.platform === 'win32' ? `Stop-Process -Id ${HIDDEN_LINE} -Force` : `kill ${HIDDEN_LINE}`
    expect(note, 'the legacy resident was not named with its stop command').toContain(command)
    expect(note).toContain('started before install ids')
    const legacyPart = note.slice(note.indexOf(`pid ${HIDDEN_LINE}`), note.indexOf(command))
    expect(legacyPart, 'the legacy resident was described as an elevated process').not.toContain('elevated')
    expect(note, 'the process with a hidden command line lost its own message').toContain(`pid ${hidden}`)
    expect(note).toContain('elevated process')
    expect(note, 'a hidden process was given a hand-stop command it may not be owed').not.toContain(command.replace(String(HIDDEN_LINE), String(hidden)))
    expect(report.unconfirmed?.slice().sort(), 'doctor reads unconfirmed, which must keep both').toEqual([HIDDEN_LINE, hidden])
  })

  it('accepts the --install-id=<id> form', async () => {
    const report = await retire([row(STRAY, `node ${entry} --worker-daemon --install-id=${ID} --data-dir /x`, 'T1')])
    expect(report.retired).toEqual([STRAY])
  })

  it('reports a failed process-table read as a notice that no stray was ended', async () => {
    spies.table.mockReturnValue({ reason: 'PowerShell exited with code 1' })
    const report = await retireStrayResidents({ kinds: ['worker'], installId: ID, deadlineMs: 60_000 })
    expect(spies.terminate).not.toHaveBeenCalled()
    expect(describeRetirement(report)).toMatch(/could not list processes; no stray was ended/)
  })
})
