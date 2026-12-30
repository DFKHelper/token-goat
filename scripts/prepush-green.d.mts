export const MAX_ENTRIES: number
export const STATIC_LEG: string
export interface KeyParts {
  leg: string
  platform: string
  node: string
  root: string
  deps: string
  dist: string
  env: string
}
export interface GreenEntry extends KeyParts {
  tree: string
  at: number
  done: string[]
}
export function reuseOff(env: Record<string, string | undefined>): boolean
export function recordOff(env: Record<string, string | undefined>): boolean
export const SNAPSHOT_TIMEOUT_MS: number
export function killTree(child: { pid?: number; kill?: () => unknown; stdout?: { destroy(): unknown } | null; exitCode?: number | null; signalCode?: string | null }): void
export function stopOnSignals(exit?: (code: number) => unknown): () => void
export function repoRoot(cwd: string, timeoutMs?: number): Promise<string | null>
export function treeId(root: string | null, timeoutMs?: number): Promise<string | null>
export function snapshotTree(root: string, publish: string | undefined, wt: string, timeoutMs?: number): Promise<string | null>
export function keyParts(root: string, leg: string, env?: Record<string, string | undefined>): KeyParts
export function storePath(root: string | null, env?: Record<string, string | undefined>, timeoutMs?: number): Promise<string | null>
export function readEntries(store: string): GreenEntry[]
export function isGreen(store: string, tree: string, parts: KeyParts, name: string): boolean
export function recordGreen(store: string, tree: string, parts: KeyParts, names: string[], now?: number): void
export function runChecked(root: string | null, name: string, leg: string, cmd: string[], env?: Record<string, string | undefined>, publish?: string, deadlineMs?: number): Promise<number>
export function splitGreen(files: string[], entries: GreenEntry[], tree: string, parts: KeyParts, staticParts: KeyParts, pkgPath?: string): { keep: string[]; reused: string[] }
export function fastGuardsLeftOut(pkgPath?: string): Set<string> | null
