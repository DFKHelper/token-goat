import { expect, it } from 'vitest'
import { spawnAsync } from './helpers/spawn_async.js'

// A runtime's unhandled error ends the process by a signal: no exit status, and the stdout it wrote before that.
it.skipIf(process.platform === 'win32')('reports a child ended by a signal as no status, with that signal and its stdout', async () => {
  const r = await spawnAsync(
    process.execPath,
    ['-e', "process.stdout.write('crashing'); process.kill(process.pid, 'SIGABRT')"],
    { timeoutMs: 20_000 },
  )
  expect(r.status).toBeNull()
  expect(r.signal).toBe('SIGABRT')
  expect(r.timedOut).toBe(false)
  expect(r.stdout).toBe('crashing')
})

// The child outlives its timer by far and still ends by itself if the timer never fires.
it('reports a child its timer ended as timed out, not as a clean exit', async () => {
  const r = await spawnAsync(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 300 })
  expect(r.timedOut).toBe(true)
  expect(r.status).not.toBe(0)
})
