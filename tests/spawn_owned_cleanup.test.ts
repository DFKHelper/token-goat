/** What spawnSyncOwned leaves behind when a run does not end by itself: a run hook that throws, and a real timeout. */
import { type SpawnSyncOptions, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { killAllIfCommandLine } from './helpers/kill_if_command_line.js'
import { processesCarrying } from './helpers/process_listing.js'
import { slash, bashAvailable, GIT_BASH, untilEvent, ROW_TIMEOUT_MS } from './helpers/prepush_reaper_rows.js'
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { removeTree } from './helpers/remove_tree.js'

describe('a run that does not end by itself leaves no process behind', { timeout: ROW_TIMEOUT_MS }, () => {
  let dir = ''
  let needle = ''
  const file = (name: string): string => path.join(dir, name)

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'spawn-owned-cleanup-'))
    needle = slash(file('never_'))
    // The grandchild ends by itself only once its own script is removed, so a row that fails cannot leave it looping for ever.
    writeFileSync(file('never_grand.sh'), [`echo started >>"${slash(file('grand.trace'))}"`, 'while [[ -e "${BASH_SOURCE[0]}" ]]; do sleep 1; done', ''].join('\n'))
    writeFileSync(file('never_parent.sh'), [`bash "${slash(file('never_grand.sh'))}"`, ''].join('\n'))
  })

  afterEach(() => {
    killAllIfCommandLine(processesCarrying(needle), (c) => c.includes(needle), { tree: true })
    removeTree(dir)
  })

  it.skipIf(!bashAvailable)('ends what a run hook started when the hook throws', () => {
    let started = false
    const throwing = (shell: string, args: readonly string[], options: SpawnSyncOptions): never => {
      spawn(shell, args, options)
      started = untilEvent(() => existsSync(file('grand.trace')) && readFileSync(file('grand.trace'), 'utf8').includes('started'))
      throw new Error('the run hook failed')
    }
    expect(() => spawnSyncOwned(GIT_BASH, [slash(file('never_parent.sh'))], { stdio: 'ignore', traceDir: dir, run: throwing })).toThrow('the run hook failed')
    expect(started, 'the grandchild never started, so the row proves nothing').toBe(true)
    expect(processesCarrying(needle), 'a process the run hook started outlived the run').toEqual([])
  })

  // No run hook: Node's own timeout ends the shell. The run never ends by itself, so the timeout always happens; whether the grandchild had started by then is not asserted.
  it.skipIf(!bashAvailable)('ends the whole tree of a run that its own timeout ended', () => {
    const r = spawnSyncOwned(GIT_BASH, [slash(file('never_parent.sh'))], { stdio: 'ignore', traceDir: dir, returnOnTimeout: true, timeout: 2_000 })
    expect((r.error as NodeJS.ErrnoException | undefined)?.code, 'the timed-out run did not return its ETIMEDOUT result').toBe('ETIMEDOUT')
    expect(processesCarrying(needle), 'a process of the timed-out run outlived it').toEqual([])
  })
})
