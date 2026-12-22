type ProcessRow = {
  pid: number
  ppid: number
  createdMs: number
}

type ProcessIdentity = {
  pid: number
  createdMs: number
}

export const PROCESS_TERMINATE_SCRIPT: string

type InstallDecision = {
  other: string | null
  reason: string
  sameInstall: boolean
}

type HookEntryState = 'here' | 'elsewhere' | 'absent'

export function chooseInstallDecision(options: {
  force?: boolean
  found: { dir: string | null; reason: string }
  checkoutRoot?: string
  hookStates?: readonly HookEntryState[]
  otherEntry?: string | null
  windows?: boolean
}): InstallDecision

type NativeSelftestResult = { ok: true } | { ok: false; reason?: string }

type NativeHydrationResult =
  | { status: 'skipped'; reason: string }
  | { status: 'present' | 'hydrated'; destination: string; version?: string; reason?: string }
  | { status: 'failed'; reason: string }

export function hydrateNativeHookClient(options?: {
  checkoutRoot?: string
  globalRoot?: string | null
  platform?: NodeJS.Platform
  arch?: string
  selftest?: (file: string) => NativeSelftestResult
}): NativeHydrationResult

export function makeBundleExecutable(file: string, platform?: NodeJS.Platform): void

export function hookCommandPaths(command: string): string[]

export function npmRootTimeoutMs(env?: NodeJS.ProcessEnv): number

export function gitProbeTimeoutMs(env?: NodeJS.ProcessEnv): number

export function runGitProbe(
  executable: string,
  args: readonly string[],
  cwd: string,
): import('node:child_process').SpawnSyncReturns<string>

export function selectSurvivors(
  rows: readonly ProcessRow[],
  rootPid: number,
  spawnedAtMs: number,
  rootExitedAtMs: number,
  rootExited?: boolean,
): ProcessIdentity[]

export function selectWindowsOwnedTargets(
  rows: readonly ProcessRow[],
  rootPid: number,
  spawnedAtMs: number,
  rootExitedAtMs: number,
  verifiedOwned: ReadonlyMap<number, { createdMs: number; maxChildCreatedMs: number }>,
  rootVerificationFailed: boolean,
): ProcessIdentity[]

export function shouldKillSurvivor(
  target: ProcessIdentity,
  current: ProcessIdentity | null | undefined,
  excludedPids?: ReadonlySet<number>,
): boolean

export function killVerifiedSurvivors(
  targets: readonly ProcessIdentity[],
  readCurrent: (pid: number) => ProcessIdentity | null | undefined,
  killFn: (targets: readonly ProcessIdentity[]) => void,
  excludedPids?: ReadonlySet<number>,
): ProcessIdentity[]

type WindowsProcessTerminationResult = {
  pid: number
  createdMs: number
  verified: boolean
  cutoffMs: number
}

type WindowsOwnedTreeDrainOptions = {
  snapshotFn: () => readonly ProcessRow[] | null
  killBatchFn: (targets: readonly ProcessIdentity[]) => false | readonly WindowsProcessTerminationResult[]
  maxPasses?: number
}

type WindowsOwnedTreeOptions = {
  snapshotFn?: WindowsOwnedTreeDrainOptions['snapshotFn']
  killBatchFn?: WindowsOwnedTreeDrainOptions['killBatchFn']
  maxPasses?: number
  runWindowsPowerShellFn?: (
    script: string,
    targets?: readonly ProcessIdentity[],
  ) => {
    status: number | null
    stdout: string
    stderr: string
    error?: Error
  }
}

type WindowsOwnedTreeDrainResult =
  | { status: 'converged'; passes: number }
  | { status: 'aborted'; passes: number; reason: 'snapshot' | 'kill' }
  | { status: 'exhausted'; passes: number }

export function drainWindowsOwnedTree(
  rootPid: number,
  spawnedAtMs: number,
  rootExitedAtMs: number,
  options: WindowsOwnedTreeDrainOptions,
): WindowsOwnedTreeDrainResult

export function endWindowsOwnedTree(
  rootPid: number | undefined,
  spawnedAtMs: number,
  rootExitedAtMs: number,
  options?: WindowsOwnedTreeOptions,
): WindowsOwnedTreeDrainResult | undefined
