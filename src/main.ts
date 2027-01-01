/** Package executable. Thin shim over {@link run} in `cli.ts`. `run` sets `process.exitCode` rather than calling `process.exit()`, so we let the event loop drain naturally — this guarantees buffered stdout is flushed before the process ends, which a hard `exit()` can truncate on Windows pipes. A read-only command whose output goes to a pipe is offered to a resident server first (hook_client.ts), and the CLI is only loaded when none answers: loading it is most of what such a call costs, and a server has already paid for that once. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { formatCommandError } from './command_error.js'
import { runCliViaServer, serverEnabled } from './hook_client.js'
import { parseDirectHookArgv } from './direct_hook_argv.js'
import { displaySafeText } from './paths.js'
import { installEpipeGuard } from './process_util.js'
import { VERSION } from './version.js'

/** The Node.js range package.json allows, read on the failure path only so no hook start-up set carries it; a bundle with no package.json beside it says so plainly. */
function requiredNodeRange(): string {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')) as { engines?: { node?: string } }
    return manifest.engines?.node ?? 'a newer version'
  } catch {
    return 'a newer version'
  }
}

/** A Node without the built-in node:sqlite module cannot load the CLI at all. Returns true when `error` is that load failure and it has been answered: `token-goat hook` gives the host's safe `{}` and exits 0, any other command prints one line and exits 1. */
function answerNodeWithoutSqlite(error: unknown): boolean {
  const failure = error as { code?: unknown; message?: unknown } | null
  if (failure?.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' || !String(failure.message).includes('node:sqlite')) return false
  if (process.argv[2] !== 'hook') {
    process.stderr.write(`${formatCommandError(new Error(`needs Node.js ${requiredNodeRange()} for the built-in node:sqlite module; this is ${process.version}. Install a newer Node.js.`))}\n`)
    process.exitCode = 1
    return true
  }
  process.stdout.write('{}')
  return true
}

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

/** Ask a running server to answer a direct `token-goat hook <event>` call; `false` runs it locally. The module that does it loads only for such a call. */
async function runHookViaServer(argv: readonly string[]): Promise<boolean> {
  try {
    const call = parseDirectHookArgv(argv)
    if (call === undefined || process.stdin.isTTY === true || !serverEnabled()) return false
    return await (await import('./direct_hook.js')).runDirectHook(call)
  } catch {
    return false
  }
}

/** `--version` or `-v` as the whole command line: the one line commander would print, answered without loading the CLI. Any further argument goes to commander as before. */
function answerVersionFlag(argv: readonly string[]): boolean {
  if (argv.length !== 3 || (argv[2] !== '--version' && argv[2] !== '-v')) return false
  process.stdout.write(`${VERSION}\n`)
  return true
}

void (async () => {
  const argv = process.argv
  if (answerVersionFlag(argv)) return
  const started = performance.now()
  const served = (await runCliViaServer(argv)) || (await runHookViaServer(argv))
  const serverStalled = process.platform === 'win32' && performance.now() - started >= SERVER_STALL_THRESHOLD_MS
  let commandFailed = false
  try {
    if (!served) await (await import('./cli.js')).run(argv, { armHookWatchdog: true })
  } catch (error) {
    if (answerNodeWithoutSqlite(error)) return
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
