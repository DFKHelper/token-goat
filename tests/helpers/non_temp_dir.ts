import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

/** A folder name prefix under the repo's ignored `.tmp`, for `mkdtempSync`: the shell read extractors treat a relative path of a command that ran under the system temp folder as a temp file and skip it, so a fixture folder for a read they must book lives here instead. */
export function nonTempPrefix(name: string): string {
  const base = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.tmp')
  fs.mkdirSync(base, { recursive: true })
  return path.join(base, name)
}
