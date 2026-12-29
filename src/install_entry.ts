import * as fs from 'fs'
import { installedLauncher, npmInvocation } from './cli_upgrade.js'
import { quotedArg } from './hint_suggestion_guard.js'
import { displaySafePath } from './paths.js'
import { isDevCheckoutEntry } from './entry_command.js'

// limit: npm root -g bound, 2x the 29.6 s measured here; revisit-when: npm root -g takes over 60 s on a supported host.
const NPM_ROOT_TIMEOUT_MS = 60_000

/** The bundle the npm global install runs (`npm root -g`), or null when npm cannot say, runs past its deadline, or the file is absent. */
export function globalEntryPath(): string | null {
  const npm = npmInvocation({ platform: process.platform, env: process.env, execPath: process.execPath, exists: (p) => fs.existsSync(p) })
  return npm === null ? null : installedLauncher(npm, { timeoutMs: NPM_ROOT_TIMEOUT_MS })
}

/** Refuses a git checkout bundle as the hook entry unless dev is set; the error names the global entry. */
export function assertHookEntryAllowed(entryPath: string | undefined, opts: { dev: boolean; globalEntry?: () => string | null }): void {
  if (opts.dev || !isDevCheckoutEntry(entryPath)) return
  const installed = (opts.globalEntry ?? globalEntryPath)()
  const devFlag = installed !== null && isDevCheckoutEntry(installed) ? ' --dev' : ''
  const instead = installed === null ? 'the npm global install (npm install -g token-goat)' : `node ${quotedArg(installed)} install${devFlag}`
  throw new Error(`refusing to register ${displaySafePath(entryPath ?? '')} as the hook entry: it runs from a git checkout. Run ${instead} instead, or re-run token-goat install --dev to register this checkout on purpose.`)
}
