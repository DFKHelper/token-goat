/** The stamp of the build on disk: size and time of each bundle entry file, so a long-lived server can tell that its install was replaced. */

import * as fs from 'node:fs'

import { bundleEntryFiles } from './hook_ipc.js'

// A missing file is a verdict on the build; any other read error is none, so the server neither retires nor starts.
export function bundleStamp(): string | undefined {
  const parts: string[] = []
  for (const f of bundleEntryFiles()) {
    try {
      const st = fs.statSync(f)
      parts.push(`${st.size}:${st.mtimeMs}`)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      parts.push('-')
    }
  }
  return parts.join('|')
}
