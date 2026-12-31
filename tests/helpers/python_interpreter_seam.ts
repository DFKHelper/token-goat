import type { SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process'
import { vi } from 'vitest'

// Provenance: FORMAT-DERIVED. The command names are the ones pythonSyntaxIssue (src/write_guards.ts) runs on each platform.
const PYTHON_COMMANDS = new Set(['python', 'python3', 'py'])

type SpawnSync = (command: string, args: readonly string[], options: SpawnSyncOptions) => SpawnSyncReturns<string | Buffer>

export interface PythonAnswer {
  command: string
  status: number | null
  errorCode: string | undefined
}

// Set only while checkWithRealPython runs, so other tests keep the product's options unchanged.
let active = false
let recorded: PythonAnswer[] = []

// Runs the real spawnSync; for python, python3 and py only, the product's timeout is removed and the answer is recorded.
export function seamSpawnSync(
  actual: SpawnSync,
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions,
): SpawnSyncReturns<string | Buffer> {
  if (!active || !PYTHON_COMMANDS.has(command)) return actual(command, args, options)
  const unlimited: SpawnSyncOptions = { ...options }
  delete unlimited.timeout
  const result = actual(command, args, unlimited)
  recorded.push({ command, status: result.status, errorCode: (result.error as NodeJS.ErrnoException | undefined)?.code })
  return result
}

// Runs one check with real interpreters and a frozen Date.now, so the product's 5 s deadline cannot expire between interpreters.
export function checkWithRealPython<T>(check: () => T): { value: T; answers: PythonAnswer[] } {
  const now = Date.now()
  const frozen = vi.spyOn(Date, 'now').mockReturnValue(now)
  active = true
  recorded = []
  try {
    const value = check()
    return { value, answers: recorded }
  } finally {
    active = false
    frozen.mockRestore()
  }
}
