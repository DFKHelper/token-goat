// Provenance: HAND-DERIVED from the loop's exit paths in src/worker.ts::runWorkerLoop (each deliberate ending writes one line naming its reason; a soft memory handoff names the pid), driven through the injected retire options so no clock or machine load decides the outcome.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { runWorkerLoop } from '../src/worker.js'
import { workerErrorLogPath } from '../src/worker_lifecycle.js'

const made: string[] = []
function tempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  made.push(dir)
  return dir
}

afterEach(() => {
  closeAllDbs()
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function endingLines(dir: string): string[] {
  const logPath = workerErrorLogPath(dir)
  if (!fs.existsSync(logPath)) return []
  return fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('worker ending:'))
}

describe('every deliberate worker ending writes one line naming its reason', () => {
  it('logs the idle exit with its reason and this pid', async () => {
    const dir = tempDir('ending-idle-')
    await runWorkerLoop(dir, 5, () => false, { idleExitMs: 0, pidFileGraceMs: 60_000 })
    const lines = endingLines(dir)
    expect(lines, 'an idle exit wrote no line naming its reason').toHaveLength(1)
    expect(lines[0], 'the idle exit line does not name the idle reason').toContain('worker ending: idle for')
    expect(lines[0], 'the idle exit line does not carry this pid').toContain(`pid ${process.pid}`)
  })

  it('logs a stop request with its reason', async () => {
    const dir = tempDir('ending-stop-')
    await runWorkerLoop(dir, 5, () => true, { idleExitMs: 60_000, pidFileGraceMs: 60_000 })
    const lines = endingLines(dir)
    expect(lines, 'a stop request wrote no line naming its reason').toHaveLength(1)
    expect(lines[0], 'the stop line does not name the stop reason').toContain('worker ending: stop requested')
  })

  it('logs a soft memory handoff with its pid and whether work remains', async () => {
    const dir = tempDir('ending-memory-')
    let stopCalls = 0
    await runWorkerLoop(dir, 5, () => stopCalls++ > 50, {
      idleExitMs: 60_000,
      pidFileGraceMs: 60_000,
      rssRetireBytes: 1,
      memoryRssBytes: () => 2,
      maxRssBytes: 0,
    })
    const lines = endingLines(dir)
    expect(lines, 'a memory handoff wrote no line naming its reason').toHaveLength(1)
    expect(lines[0], 'the memory handoff line does not name the RSS ceiling').toContain('worker ending: memory handoff at the RSS ceiling')
    expect(lines[0], 'the memory handoff line does not carry this pid').toContain(`pid ${process.pid}`)
    expect(lines[0], 'the memory handoff line does not say whether work remains').toMatch(/no queued work remains|queued work remains/)
  })
})
