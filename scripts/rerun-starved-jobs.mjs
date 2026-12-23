// Re-runs a CI run whose only failures are jobs that never got a runner. GitHub cancels a job that waits about 24 minutes without a free hosted runner, so a macOS shortage turns main red although no test ran. Called by .github/workflows/rerun-starved-jobs.yml after each CI run on main.
import { execFileSync } from 'node:child_process'

import { isMainModule } from './is-main-module.mjs'

// Six attempts at up to 25 minutes each bound the retries to a few hours; a longer shortage needs a person.
export const MAX_ATTEMPTS = 6

// The summary job fails whenever a shard did not succeed, so its own failure says nothing new.
const SUMMARY_JOB = 'test'

/** Decide from one finished run attempt. `tipSha` is the branch's current commit: a superseded run is never revived, because it would cancel the newer one through the concurrency group. */
export function decideRerun(run, jobs, tipSha) {
  if (run.conclusion !== 'failure') return { rerun: false, reason: `the run ended as ${run.conclusion}` }
  if (run.head_sha !== tipSha) return { rerun: false, reason: 'a newer commit is on the branch' }
  if (run.run_attempt >= MAX_ATTEMPTS) return { rerun: false, reason: `attempt ${run.run_attempt} was the last one allowed` }
  const bad = jobs.filter((j) => j.name !== SUMMARY_JOB && j.conclusion !== 'success' && j.conclusion !== 'skipped')
  const starved = bad.filter((j) => j.conclusion === 'cancelled' && Array.isArray(j.steps) && j.steps.length === 0)
  if (starved.length === 0) return { rerun: false, reason: 'no job was left without a runner' }
  const real = bad.filter((j) => !starved.includes(j))
  if (real.length > 0) return { rerun: false, reason: `a job failed on its own: ${real.map((j) => j.name).join(', ')}` }
  return { rerun: true, reason: `no runner was free for: ${starved.map((j) => j.name).join(', ')}` }
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 })
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY
  const runId = process.env.CI_RUN_ID
  if (!repo || !/^\d+$/.test(runId ?? '')) throw new Error('GITHUB_REPOSITORY and a numeric CI_RUN_ID are required')
  const run = JSON.parse(gh(['api', `repos/${repo}/actions/runs/${runId}`]))
  const { total_count: total, jobs } = JSON.parse(gh(['api', `repos/${repo}/actions/runs/${runId}/attempts/${run.run_attempt}/jobs?per_page=100`]))
  if (jobs.length < total) throw new Error(`read ${jobs.length} of ${total} jobs; add paging before trusting this list`)
  const tipSha = JSON.parse(gh(['api', `repos/${repo}/branches/${encodeURIComponent(run.head_branch)}`])).commit.sha
  const { rerun, reason } = decideRerun(run, jobs, tipSha)
  console.log(`${rerun ? 're-running' : 'not re-running'} attempt ${run.run_attempt} of run ${runId}: ${reason}`)
  if (rerun) gh(['api', '--method', 'POST', `repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`])
}

if (isMainModule(import.meta.url)) main()
