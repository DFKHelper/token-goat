/** Package executable. Thin shim over {@link run} in `cli.ts`. `run` sets `process.exitCode` rather than calling `process.exit()`, so we let the event loop drain naturally — this guarantees buffered stdout is flushed before the process ends, which a hard `exit()` can truncate on Windows pipes. A read-only command whose output goes to a pipe is offered to a resident server first (hook_client.ts), and the CLI is only loaded when none answers: loading it is most of what such a call costs, and a server has already paid for that once. */

import { runCliViaServer } from './hook_client.js'
import { displaySafeText } from './paths.js'
import { installEpipeGuard } from './process_util.js'

// Must be installed before any output is produced: a consumer that closes early (`| head -2`) makes the very first large write fail with EPIPE, which is an unhandled 'error' event and a crash.
installEpipeGuard()

// A normal slot answers in 1-3ms; a slow Windows pipe connect can outlive its handshake.
const SERVER_STALL_THRESHOLD_MS = 100

function flush(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || stream.writableEnded) return Promise.resolve()
  return new Promise((resolve) => {
    try {
      stream.write('', () => resolve())
    } catch {
      resolve()
    }
  })
}

void (async () => {
  const started = performance.now()
  const served = await runCliViaServer(process.argv)
  const serverStalled = process.platform === 'win32' && performance.now() - started >= SERVER_STALL_THRESHOLD_MS
  let commandFailed = false
  try {
    if (!served) await (await import('./cli.js')).run(process.argv, { armHookWatchdog: true })
  } catch (error) {
    if (!serverStalled) throw error
    commandFailed = true
    process.exitCode = 1
    const message = error instanceof Error ? error.stack ?? error.message : String(error)
    process.stderr.write(`${displaySafeText(message)}\n`)
  } finally {
    if (serverStalled) {
      await Promise.all([flush(process.stdout), flush(process.stderr)])
      process.exit(process.exitCode ?? (commandFailed ? 1 : 0))
    }
  }
})()
