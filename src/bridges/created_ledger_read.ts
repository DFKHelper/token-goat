// The read side of the created-configs ledger, split from created_configs.ts so a hook that only asks whether token-goat created a file does not load the writers, the backup trimmers and the undo code.
import * as fs from 'fs'
import * as path from 'path'

import { dataDir } from '../constants.js'
import { normalizePath } from '../paths.js'
import { foldPath } from '../util.js'

/** Ledger suffix of the entry naming a settings file that holds token-goat hooks, whoever created the file. */
export const HOOK_CONFIG_SUFFIX = '#hook-config'

export function ledgerPath(): string {
  return path.join(dataDir(), 'created-configs.json')
}

/** Separator- and drive-normalized, case PRESERVED: a ledger entry has to be able to name the file it recorded. Case folding used to happen here, which made every entry both the match key and a path that no longer existed. `backupFile` stamps a backup with `new Date().toISOString()`, so the real name carries an uppercase `T` and `Z` (`settings.json.bak.2026-09-12T00-00-00-000Z`) and the folded entry named `...t00-00-00-000z`. On Windows and a default macOS volume that resolves to the same file and nothing looked wrong; on Linux the unlink missed, `removeCreatedBackups` reported 0, and every backup token-goat wrote was orphaned in a directory the user had been told it was gone from -- the exact failure the ledger exists to prevent, on the one platform CI would have caught it on had these commits been pushed. */
export function keyOf(filePath: string): string {
  return normalizePath(path.resolve(filePath))
}

/** The comparison form of a key. Matching still folds, because install and uninstall are separate runs that can spell the same path with different case. Only matching: what gets unlinked is the entry as recorded. Through {@link foldPath}, which asks the platform, and NOT an unconditional `.toLowerCase()`. On a case-SENSITIVE filesystem `/home/u/Repo/.zed/settings.json` and `/home/u/repo/.zed/settings.json` are two different files that fold to one key, and this ledger answers a delete question: `uninstallZed` does `if (empty && takeCreatedConfig(settingsPath)) { rm }`, so the other directory's entry answered "token-goat created this" and the caller removed a settings file the user wrote. `recordCreatedConfig` carried the mirror of it -- the second directory's entry was never recorded at all, orphaning its backups at uninstall. The codebase already had the platform-correct primitive; this module was the one bypassing it. */
export function foldKey(key: string): string {
  const markerIndex = key.lastIndexOf('#')
  const suffix = key.slice(markerIndex)
  const hasMarker =
    markerIndex > 0 &&
    (suffix === HOOK_CONFIG_SUFFIX || suffix.startsWith('#root-key=') || suffix.startsWith('#turned-off='))
  const pathPart = hasMarker ? key.slice(0, markerIndex) : key
  return foldPath(`${normalizePath(pathPart)}${hasMarker ? suffix : ''}`)
}

export function readLedger(): string[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

/** True when token-goat on THIS machine created `filePath`, without forgetting it. Separate from {@link takeCreatedConfig} because the two questions differ: uninstall asks once and must not be able to answer twice, while a hook asks on every invocation and must keep getting the same answer. Same failure direction as everything else here -- an unreadable or purged ledger answers "not ours". */
export function hasCreatedConfig(filePath: string): boolean {
  const key = foldKey(keyOf(filePath))
  return readLedger().some((entry) => foldKey(entry) === key)
}
