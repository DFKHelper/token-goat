import { DEPENDENCY_DIR_PATTERN } from '../path_containment.js'

const STACK_FRAME_PREFIX_RE = /^\s*(?:at\s+|❯\s+|File\s+["'])/
// The dependency directories are the shared list; `node:internal` and `System.` are not directories, so they stay here.
const EXTERNAL_FRAME_RE = new RegExp(String.raw`(?:${DEPENDENCY_DIR_PATTERN}[\\/]|node:internal[\\/]|System\.)`, 'i')

export function isExternalStackTraceFrame(line: string): boolean {
  return STACK_FRAME_PREFIX_RE.test(line) && EXTERNAL_FRAME_RE.test(line)
}

export function externalStackFrameNote(count: number): string {
  return `  [token-goat: collapsed ${count} external stack frame${count === 1 ? '' : 's'}]`
}
