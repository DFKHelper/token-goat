import { DEPENDENCY_DIR_PATTERN } from '../path_containment.js'

const STACK_FRAME_PREFIX_RE = /^\s*(?:at\s+|❯\s+|File\s+["'])/
// Each folder name must start a path segment (or follow `(`, a space or a quote), so `my_node_modules/` and `mysite-packages/` stay the user's own The dependency directories are the shared list in path_containment.ts; `node:internal` is not a directory, so it stays here.
const EXTERNAL_FRAME_RE = new RegExp(String.raw`(?:^|[\s(/\\"'])(?:${DEPENDENCY_DIR_PATTERN}|node:internal)[\\/]`, 'i')
// A .NET framework frame names its method from the first word: `at System.Linq.Enumerable...`; `at InventorySystem.Services` is the user's
const EXTERNAL_NAMESPACE_RE = /^\s*(?:at\s+(?:async\s+)?|❯\s+)System\./

export function isExternalStackTraceFrame(line: string): boolean {
  return STACK_FRAME_PREFIX_RE.test(line) && (EXTERNAL_FRAME_RE.test(line) || EXTERNAL_NAMESPACE_RE.test(line))
}

export function externalStackFrameNote(count: number): string {
  return `  [token-goat: collapsed ${count} external stack frame${count === 1 ? '' : 's'}]`
}
