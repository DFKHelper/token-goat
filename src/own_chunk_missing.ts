import { bundleStamp } from './bundle_stamp.js'

/** What a session that outlived an upgrade should be told when it asks for code that npm removed. The build splits into hashed `token-goat-chunk-*.mjs` files that are loaded the first time they are needed; `upgrade` replaces the install, so a session opened before it names a file that is gone and Node's own message says nothing of why. */

/** The chunk Node could not find, by the build's naming (see CHUNK_PREFIX in esbuild.config.mjs). The file that was asking is no evidence: only the module named as missing counts. */
const MISSING_OWN_CHUNK = /Cannot find module '[^']*(token-goat-chunk-[A-Za-z0-9_-]+\.mjs)'/

/** The build a server started from, against a reader of the bundle's files now. */
export interface BuildStamps {
  started: string | undefined
  now: () => string | undefined
}

let startedStamp: string | undefined

/** Called once when a long-lived server starts, so a later failed load can be judged against the build that was running then. */
export function rememberStartedBuild(): void {
  startedStamp = bundleStamp()
}

const sinceStart: BuildStamps = {
  get started() {
    return startedStamp
  },
  now: bundleStamp,
}

function upgradedText(what: string): string {
  return `token-goat was upgraded while this session was open, so ${what} is no longer on disk. Restart this session (or the host that started it) to load the new version.`
}

/** The message of `err`. When Node failed to find one of token-goat's own chunks, or a load failed after the bundle files were replaced since the server started (the same stamp the hook server retires on), a message that says token-goat was upgraded and the session has to be restarted. Any other error keeps its message, and no file is read for it. */
export function explainMissingOwnChunk(err: unknown, build: BuildStamps = sinceStart): string {
  if (!(err instanceof Error)) return String(err)
  const code = (err as { code?: unknown }).code
  if (code !== 'ERR_MODULE_NOT_FOUND') return err.message
  const chunk = MISSING_OWN_CHUNK.exec(err.message)?.[1]
  if (chunk !== undefined) return upgradedText(chunk)
  const started = build.started
  if (started === undefined) return err.message
  const now = build.now()
  return now !== undefined && now !== started ? upgradedText('part of it') : err.message
}
