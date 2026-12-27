const STACK_FRAME_PREFIX_RE = /^\s*(?:at\s+|❯\s+|File\s+["'])/
// Each folder name must start a path segment (or follow `(`, a space or a quote), so `my_node_modules/` and `mysite-packages/` stay the user's own
const EXTERNAL_FRAME_RE = /(?:^|[\s(/\\"'])(?:node_modules[\\/]|node:internal[\\/]|site-packages[\\/]|dist-packages[\\/])/i
// A .NET framework frame names its method from the first word: `at System.Linq.Enumerable...`; `at InventorySystem.Services` is the user's
const EXTERNAL_NAMESPACE_RE = /^\s*(?:at\s+(?:async\s+)?|❯\s+)System\./

export function isExternalStackTraceFrame(line: string): boolean {
  return STACK_FRAME_PREFIX_RE.test(line) && (EXTERNAL_FRAME_RE.test(line) || EXTERNAL_NAMESPACE_RE.test(line))
}

export function externalStackFrameNote(count: number): string {
  return `  [token-goat: collapsed ${count} external stack frame${count === 1 ? '' : 's'}]`
}
