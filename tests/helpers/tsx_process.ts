import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

/** tsx by full URL: Node looks a bare `tsx` up from the child's working folder, so a child started in a temp folder would not find it. */
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href

/** Build Node args for a TypeScript child without invoking tsx's IPC-based CLI. */
export function tsxProcessArgs(entry: string, ...args: string[]): string[] {
  // --import is unavailable on early Node 18 releases still allowed by package.json.
  const loaderFlag = process.allowedNodeEnvironmentFlags.has('--import') ? '--import' : '--loader'
  return [loaderFlag, TSX_LOADER, entry, ...args]
}
