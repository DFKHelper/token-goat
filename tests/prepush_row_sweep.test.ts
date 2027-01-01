/** The sweep a pre-push test row runs after itself (endRowProcesses): it must end a tagged process a tagless shell starts after the first list was read, and it must signal nothing that carries another tag or another row's directory. Fixture provenance: HAND-DERIVED, node child processes written for this file; the macOS CI log of the failing job shows the symptom ("processes started by this run are still running: 3980"). */
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { endRowProcesses, killIfCommandLine, tiedToHandles } from './helpers/kill_if_command_line.js'
import { processAlive } from './helpers/process_alive.js'
import { pause, processesCarrying } from './helpers/process_listing.js'

// Every sleep of two seconds or more that a row file writes and the sweep cannot match: the sweep and the leftover check find a process by `300.<tag>` alone, so any other long sleep outlives its row unseen, or is listed with nothing able to end it. Comment lines are skipped, and a backslash is dropped so a matcher's escaped dot reads as the sleep it matches.
const unsweepableSleeps = (text: string): string[] =>
  text
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('//'))
    .flatMap((l) => [...l.matchAll(/\bsleep (\d[^\s'"`;&)]*)/g)].map((m) => (m[1] as string).replaceAll('\\', '')))
    .filter((arg) => arg !== '300.${tag}' && !(Number(arg) < 2))
    .map((arg) => `sleep ${arg}`)

// A failure bound only: every wait below ends on an event, this ends a wait that never completes.
const EVENT_LIMIT_MS = 90_000
const waitFor = (done: () => boolean): boolean => {
  const until = Date.now() + EVENT_LIMIT_MS
  while (!done() && Date.now() < until) pause(100)
  return done()
}
// Read from the OS, not from the handle: the waits here block the thread, so the handle's exit event never gets to run and a killed child stays an unreaped zombie, which still answers signal 0 on Linux and macOS; processAlive reads its state.
const alive = (child: ChildProcess): boolean => child.pid !== undefined && processAlive(child.pid)

// A shell that carries the row directory in its arguments and no tag: it waits for a `go` file, then starts a child carrying the tag, as a leg or a stand-in does when it is still running at the sweep. Its own limit ends it after two minutes whoever owns it.
const LATE_SHELL = [
  "const fs = require('fs'), cp = require('child_process')",
  'const dir = process.argv[1]',
  'const end = Date.now() + 120000',
  "while (!fs.existsSync(dir + '/go') && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)",
  "if (fs.existsSync(dir + '/go')) { const c = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', '300.' + process.env.TAG], { stdio: 'ignore' }); fs.writeFileSync(dir + '/started', String(c.pid)); setTimeout(() => {}, 120000) }",
].join('; ')
// A process that carries a tag in its command line and ends itself after two minutes.
const TAGGED = ['-e', 'setTimeout(() => {}, 120000)']

describe('the sweep a pre-push test row runs after itself', { timeout: 300_000 }, () => {
  let dir = ''
  let children: ChildProcess[] = []
  let tag = ''
  const start = (args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess => {
    const child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } })
    children.push(child)
    return child
  }
  const listed = (child: ChildProcess, needle: string): boolean => child.pid !== undefined && processesCarrying(needle).includes(child.pid)

  const tagFor = (n: number): string => `${String(100_000_000 + Math.floor(Math.random() * 900_000_000))}${String(n).padStart(3, '0')}`
  const fresh = (n: number): void => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-row-sweep-'))
    tag = tagFor(n)
    children = []
  }
  afterEach(() => {
    try {
      // Each child is ended through its own handle, and what a late shell started through the tag it carries.
      for (const c of children) if (alive(c) && c.pid !== undefined) killIfCommandLine(c.pid, () => true, { tree: true, tied: tiedToHandles(children) })
      if (existsSync(path.join(dir, 'started'))) {
        const pid = Number(readFileSync(path.join(dir, 'started'), 'utf8'))
        if (processesCarrying(`300.${tag}`).includes(pid)) killIfCommandLine(pid, (c) => c.includes(`300.${tag}`), { tree: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ends a tagged process that a shell carrying no tag starts after the first list was read', () => {
    fresh(901)
    const shell = start(['-e', LATE_SHELL, dir], { TAG: tag })
    expect(waitFor(() => listed(shell, path.basename(dir))), 'the late shell never showed in the process listing').toBe(true)
    expect(processesCarrying(`300.${tag}`), 'the shell carries no tag, so the first list is empty').toEqual([])
    endRowProcesses({
      tagNeedle: `300.${tag}`,
      dirNeedle: path.basename(dir),
      afterRead: (pass) => {
        if (pass !== 0) return
        // The first list is read: let the shell go, and wait until it has started its child or has been ended.
        writeFileSync(path.join(dir, 'go'), '')
        waitFor(() => existsSync(path.join(dir, 'started')) || !alive(shell))
      },
    })
    const left = waitFor(() => processesCarrying(`300.${tag}`).length === 0) ? [] : processesCarrying(`300.${tag}`)
    expect(left, `the sweep left the process the late shell started: ${left.join(', ')}`).toEqual([])
  })

  it('reads the list again and ends a tagged process that appeared after the first read', () => {
    fresh(902)
    let late: ChildProcess | undefined
    const first = start([...TAGGED, `300.${tag}`])
    expect(waitFor(() => listed(first, `300.${tag}`)), 'the first process never showed in the process listing').toBe(true)
    endRowProcesses({
      tagNeedle: `300.${tag}`,
      dirNeedle: path.basename(dir),
      afterRead: (pass) => {
        if (pass !== 0) return
        late = start([...TAGGED, `300.${tag}`])
        waitFor(() => late !== undefined && listed(late, `300.${tag}`))
      },
    })
    expect(late, 'the hook never started the late process').toBeDefined()
    expect(waitFor(() => !alive(first)), 'the sweep left the process its first read listed').toBe(true)
    expect(waitFor(() => late !== undefined && !alive(late)), 'the sweep left the process that appeared after its first read').toBe(true)
  })

  it('can match every long sleep the reaper row files start', () => {
    // Non-vacuity: the two shapes that leaked, a short poll and the swept form.
    expect(unsweepableSleeps(["'x sleep 20.${tag}'", "'sleep 120'", "'sleep 0.05; sleep 1'", '`sleep 300.${tag} 9<&- &`'].join('\n'))).toEqual(['sleep 20.${tag}', 'sleep 120'])
    const here = fileURLToPath(new URL('.', import.meta.url))
    const rowFiles = readdirSync(here).filter((n) => /^prepush_reaper.*\.test\.ts$/.test(n) && readFileSync(path.join(here, n), 'utf8').includes('helpers/prepush_reaper_rows.js'))
    expect(rowFiles, 'the row files were not found, so nothing was checked').toContain('prepush_reaper_stall.test.ts')
    const found = [...rowFiles, 'helpers/prepush_reaper_rows.ts'].flatMap((n) => unsweepableSleeps(readFileSync(path.join(here, n), 'utf8')).map((s) => `${n}: ${s}`))
    expect(found, 'write a long sleep as `sleep 300.${tag}`, so the row sweep and the leftover check can match it').toEqual([])
  })

  it('signals nothing that carries another tag or another row directory', () => {
    fresh(903)
    const otherTag = tagFor(904)
    const otherDir = mkdtempSync(path.join(tmpdir(), 'tg-row-sweep-'))
    try {
      const strangerByTag = start([...TAGGED, `300.${otherTag}`])
      const strangerByDir = start([...TAGGED, otherDir])
      const own = start([...TAGGED, `300.${tag}`])
      const ownShell = start([...TAGGED, dir])
      expect(waitFor(() => listed(strangerByTag, `300.${otherTag}`) && listed(strangerByDir, path.basename(otherDir)) && listed(own, `300.${tag}`) && listed(ownShell, path.basename(dir))), 'a child never showed in the process listing').toBe(true)
      endRowProcesses({ tagNeedle: `300.${tag}`, dirNeedle: path.basename(dir) })
      expect(waitFor(() => !alive(own) && !alive(ownShell)), 'the sweep left a process of its own row').toBe(true)
      expect(alive(strangerByTag), 'the sweep ended a process that carries another tag').toBe(true)
      expect(alive(strangerByDir), 'the sweep ended a process of another row directory').toBe(true)
    } finally {
      rmSync(otherDir, { recursive: true, force: true })
    }
  })
})
