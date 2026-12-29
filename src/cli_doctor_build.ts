import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DoctorResult } from './doctor_result.js'
import { fencedCommand } from './hint_suggestion_guard.js'
import { reinstallCommand } from './cli_upgrade.js'
import { commandForEntry, realEntryPath } from './entry_command.js'
import { resolveOnPath } from './process_util.js'
import { extractErrorMessage } from './util.js'

const NAME = 'Hook entry build'

/** Every distinct token-goat bundle the wired hook commands run, in first-seen order, each with the settings files that wire it (`settings` is parallel to `wired`; empty when unknown). A native binary entry names none. */
function hookEntryBundles(wired: readonly (readonly string[])[], settings: readonly string[]): { bundle: string; files: string[] }[] {
  const out: { bundle: string; files: string[] }[] = []
  wired.forEach((words, i) => {
    const bundle = words.find((word) => /token-goat\.mjs$/i.test(word))
    if (bundle === undefined) return
    const file = settings[i]
    const seen = out.find((o) => o.bundle === bundle)
    if (seen === undefined) out.push({ bundle, files: file === undefined ? [] : [file] })
    else if (file !== undefined && !seen.files.includes(file)) seen.files.push(file)
  })
  return out
}

/** The SHA-256 of a bundle, or why it cannot be read (a directory, EACCES): the doctor reports that as a warning rather than throwing. */
function sha256Of(file: string): { hash: string } | { error: string } {
  try {
    return { hash: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
  } catch (e) {
    return { error: extractErrorMessage(e) }
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** The bundle the PATH `token-goat` launcher runs, or null. Reads the disk only: no npm is spawned. */
export function pathCliBundle(): string | null {
  const launcher = resolveOnPath('token-goat')
  if (launcher === null) return null
  const bundle = process.platform === 'win32'
    ? path.join(path.dirname(launcher), 'node_modules', 'token-goat', 'dist', 'token-goat.mjs')
    : realEntryPath(launcher)
  return /token-goat\.mjs$/i.test(bundle) && isFile(bundle) ? bundle : null
}

/** Compares each distinct bundle the hooks run with the one the PATH CLI runs, and names every one that differs with the settings file wiring it. Null when no hook runs a bundle. */
export function checkHookEntryBuild(wired: readonly (readonly string[])[], pathCli: () => string | null = pathCliBundle, settings: readonly string[] = []): DoctorResult | null {
  const bundles = hookEntryBundles(wired, settings)
  if (bundles.length === 0) return null
  const cli = bundles.some((b) => fs.existsSync(b.bundle)) ? pathCli() : null
  const rows = bundles.map((b) => ({ ...b, row: checkOneEntry(b.bundle, cli) }))
  const [only] = rows
  if (rows.length === 1 && only !== undefined) return only.row
  const bad = rows.filter((r) => r.row.status !== 'ok')
  if (bad.length === 0) return { name: NAME, status: 'ok', message: `every hook entry (${rows.map((r) => r.bundle).join(', ')}) matches the PATH CLI build` }
  return { name: NAME, status: 'warn', message: bad.map((r) => `${r.files.length > 0 ? `${r.files.join(', ')}: ` : ''}${r.row.message}`).join(' | ') }
}

/** Compares one hook bundle with the PATH CLI build. */
function checkOneEntry(entry: string, cli: string | null): DoctorResult {
  const fix = 'token-goat doctor --fix'
  const recovery = `Recovery: run ${fencedCommand(cli === null ? fix : commandForEntry(fix, cli))} from the installed build, then restart any running session.`
  if (!fs.existsSync(entry)) return { name: NAME, status: 'warn', message: `hooks run ${entry}, which does not exist. ${recovery}` }
  if (cli === null) {
    return { name: NAME, status: 'warn', message: `hook entry build unknown: cannot find the PATH CLI build to compare with hook entry ${entry}; run ${reinstallCommand()}.` }
  }
  const entryRead = sha256Of(entry)
  if ('error' in entryRead) return { name: NAME, status: 'warn', message: `cannot read hook entry ${entry} (${entryRead.error}). ${recovery}` }
  const cliRead = sha256Of(cli)
  if ('error' in cliRead) return { name: NAME, status: 'warn', message: `cannot read the PATH CLI build ${cli} (${cliRead.error}); run ${reinstallCommand()}.` }
  const entryHash = entryRead.hash
  const cliHash = cliRead.hash
  if (entryHash === cliHash) return { name: NAME, status: 'ok', message: `hook entry ${entry} matches the PATH CLI build` }
  return {
    name: NAME,
    status: 'warn',
    message: `hook entry build != PATH CLI build: hooks run ${entry} (sha256 ${entryHash.slice(0, 12)}), the PATH CLI runs ${cli} (sha256 ${cliHash.slice(0, 12)}). ${recovery}`,
  }
}
