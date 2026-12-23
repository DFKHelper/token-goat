export const MAX_ATTEMPTS: number

export interface FinishedRun {
  conclusion: string
  head_sha: string
  run_attempt: number
}

export interface FinishedJob {
  name: string
  conclusion: string
  steps?: readonly unknown[]
}

export function decideRerun(run: FinishedRun, jobs: readonly FinishedJob[], tipSha: string): { rerun: boolean; reason: string }
