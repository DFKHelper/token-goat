import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { killAllIfCommandLine } from './helpers/kill_if_command_line.js'
import { waitGone } from './helpers/process_alive.js'
import { spawnAsync } from './helpers/spawn_async.js'

// A detached grandchild survives a direct kill on every platform, so only a tree kill ends it.
const CHILD = [
  "const fs = require('node:fs')",
  "const { spawn } = require('node:child_process')",
  'const [tag, pidFile] = process.argv.slice(1)',
  "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', tag], { stdio: 'ignore', detached: true })",
  'fs.writeFileSync(pidFile, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }))',
  "process.stdout.write('pids-written')",
  'setInterval(() => {}, 1000)',
].join('\n')

// The 40 s budget covers waitGone's 30 s backstop, which the red case waits out before failing.
it('ends the grandchild too when the async spawn times out', async () => {
  const tag = randomUUID()
  const dir = mkdtempSync(path.join(tmpdir(), 'spawn-tree-'))
  const pidFile = path.join(dir, 'pids.json')
  let pids: { child: number; grandchild: number } | undefined
  try {
    // The timeout starts once the child has written its pids, so a slow start cannot beat it.
    await spawnAsync(process.execPath, ['-e', CHILD, tag, pidFile], { timeoutMs: 2000, timeoutStartsOn: 'pids-written' })
    expect(existsSync(pidFile), 'the child wrote no pids before it exited').toBe(true)
    pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { child: number; grandchild: number }
    expect(typeof pids.grandchild, 'the grandchild never reported a pid').toBe('number')
    expect(await waitGone(pids.child)).toBe(true)
    expect(await waitGone(pids.grandchild)).toBe(true)
  } finally {
    if (pids) killAllIfCommandLine([pids.child, pids.grandchild], (commandLine) => commandLine.includes(tag), { tree: true })
    rmSync(dir, { recursive: true, force: true })
  }
}, 40_000)

// startupStartsOn alone would never arm its bound, so the call is refused before any child is spawned.
it('refuses startupStartsOn without timeoutStartsOn, before spawning a child', async () => {
  await expect(spawnAsync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 2000, startupStartsOn: 'pids-written' })).rejects.toThrow('startupStartsOn needs timeoutStartsOn')
})

// The child prints pids-written, never this marker, so it stalls at startup with its pids already on disk.
it('ends the tree when the child stalls before its startup marker', async () => {
  const tag = randomUUID()
  const dir = mkdtempSync(path.join(tmpdir(), 'spawn-tree-'))
  const pidFile = path.join(dir, 'pids.json')
  let pids: { child: number; grandchild: number } | undefined
  let backstop: NodeJS.Timeout | undefined
  try {
    // The 5 s startup bound starts at pids-written, so the pid file exists first. Backstop: 30 s.
    const outcome = await Promise.race([
      spawnAsync(process.execPath, ['-e', CHILD, tag, pidFile], { timeoutMs: 2000, timeoutStartsOn: 'never-printed', startupStartsOn: 'pids-written', startupTimeoutMs: 5000 }).then(() => 'ended' as const),
      new Promise<'backstop'>((resolve) => { backstop = setTimeout(() => resolve('backstop'), 30_000) }),
    ])
    pids = existsSync(pidFile) ? (JSON.parse(readFileSync(pidFile, 'utf8')) as { child: number; grandchild: number }) : undefined
    expect(outcome, 'the stalled child outlived its startup bound').toBe('ended')
    expect(pids, 'the child wrote no pids before it stalled').toBeDefined()
    const { child, grandchild } = pids as { child: number; grandchild: number }
    expect(await waitGone(child)).toBe(true)
    expect(await waitGone(grandchild)).toBe(true)
  } finally {
    clearTimeout(backstop)
    if (pids) killAllIfCommandLine([pids.child, pids.grandchild], (commandLine) => commandLine.includes(tag), { tree: true })
    rmSync(dir, { recursive: true, force: true })
  }
}, 40_000)
