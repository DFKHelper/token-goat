import * as fs from 'node:fs'
import * as path from 'node:path'

import { displaySafeText } from './paths.js'

/** The old package folder npm leaves beside the installed one when a file in it is locked. */
export interface LeftoverScan {
  /** Real folders, named like npm's rename target, whose package.json is token-goat's. */
  ours: string[]
  /** Real folders named like the rename target with no package.json: part of the old copy may be gone. */
  partial: string[]
}

export interface LeftoverReport {
  removed: string[]
  /** Ours, but a file in them could not be removed (an open session holds it). */
  stuck: string[]
  partial: string[]
}

/** The name npm gives the old folder: a dot, `token-goat-`, then letters and digits only (so `token-goat-extra` and `.token-goat-a-b` are not it). */
const LEFTOVER_NAME = /^\.token-goat-[A-Za-z0-9]+$/

/** A package.json larger than this is not read: a real one is a few kilobytes. */
const MAX_PACKAGE_JSON_BYTES = 1_000_000

type Kind = 'ours' | 'partial' | 'other'

/** Judges one folder by lstat only, never through a link: a link, a file or a folder with a different or unreadable package.json is `other`. */
function classify(dir: string): Kind {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return 'other'
  } catch {
    return 'other'
  }
  const manifest = path.join(dir, 'package.json')
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(manifest)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'partial' : 'other'
  }
  if (!stat.isFile() || stat.size > MAX_PACKAGE_JSON_BYTES) return 'other'
  try {
    const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: unknown }
    return parsed.name === 'token-goat' ? 'ours' : 'other'
  } catch {
    return 'other'
  }
}

/** The leftover folders directly inside `parent` (the folder that holds the installed package). Nothing deeper is looked at. */
export function findPackageLeftovers(parent: string): LeftoverScan {
  const scan: LeftoverScan = { ours: [], partial: [] }
  let names: string[]
  try {
    names = fs.readdirSync(parent)
  } catch {
    return scan
  }
  for (const name of names.filter((n) => LEFTOVER_NAME.test(n)).sort()) {
    const dir = path.join(parent, name)
    const kind = classify(dir)
    if (kind === 'ours') scan.ours.push(dir)
    else if (kind === 'partial') scan.partial.push(dir)
  }
  return scan
}

/** Removes `dir`'s contents with package.json last, so a folder that cannot be finished still proves whose it is. A link inside is unlinked, never followed. Returns whether the folder is gone. */
function removeOurs(dir: string): boolean {
  let failed = false
  for (const entry of fs.readdirSync(dir)) {
    if (entry === 'package.json') continue
    try {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true })
    } catch {
      failed = true
    }
  }
  if (failed) return false
  try {
    fs.rmSync(path.join(dir, 'package.json'), { force: true })
    fs.rmdirSync(dir)
    return true
  } catch {
    return false
  }
}

/** Tries to remove each leftover that is ours; names those it could not finish and those with no package.json (left in place). */
export function removePackageLeftovers(parent: string): LeftoverReport {
  const scan = findPackageLeftovers(parent)
  const report: LeftoverReport = { removed: [], stuck: [], partial: scan.partial }
  for (const dir of scan.ours) {
    // Re-judged at removal time: the scan and the delete are separate steps.
    if (classify(dir) !== 'ours') continue
    const gone = ((): boolean => {
      try {
        return removeOurs(dir)
      } catch {
        return false
      }
    })()
    if (gone) report.removed.push(dir)
    else report.stuck.push(dir)
  }
  return report
}

/** The folder that holds the running package when it is an installed `token-goat` package, else null (a checkout is never searched). */
export function runningPackageParent(packageRoot: string | null): string | null {
  if (packageRoot === null || path.basename(packageRoot) !== 'token-goat') return null
  return path.dirname(packageRoot)
}

/** The line for a leftover that could not be removed. */
export function stuckLeftoverLine(dir: string): string {
  return `token-goat: an old copy of token-goat is still on disk at ${displaySafeText(dir)} because an open session still uses the old version. Close that session and run \`token-goat upgrade\` again to clear it.`
}

/** The line for a leftover-named folder with no package.json, which is never removed. */
export function partialLeftoverLine(dir: string): string {
  return `token-goat: ${displaySafeText(dir)} looks like a leftover of an old token-goat copy but holds no package.json, so it was left in place. Delete it yourself once no session uses it.`
}
