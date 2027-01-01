// Publish skips its test run only when ci.yml's `test` job passed on the released commit; otherwise it runs.
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

import { isMainModule } from './is-main-module.mjs'

const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const TEST_JOB = 'test'

function closed(reason) {
  return { ci_green: false, reason }
}

function firstLine(error) {
  return String(error?.message ?? error).split('\n')[0].slice(0, 200)
}

// Reads one list response; total_count must cover every item, so a truncated page is never judged.
function readList(text, key, what) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return { problem: `the ${what} is not JSON` }
  }
  const items = body?.[key]
  if (!Array.isArray(items) || !Number.isSafeInteger(body.total_count)) return { problem: `the ${what} has an unexpected shape` }
  if (body.total_count > items.length) return { problem: `the ${what} is incomplete (${items.length} of ${body.total_count})` }
  return { items }
}

// Pure: `api(path)` returns the text of one GET response and throws when the request fails.
export function decidePublishCiGate({ repo, sha, api }) {
  if (!REPO_PATTERN.test(repo) || !SHA_PATTERN.test(sha)) return closed('GITHUB_REPOSITORY or RELEASED_SHA is missing or malformed')
  let runsText
  try {
    runsText = api(`repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=100`)
  } catch (error) {
    return closed(`the CI run lookup failed: ${firstLine(error)}`)
  }
  const runs = readList(runsText, 'workflow_runs', 'CI run list')
  if (runs.problem) return closed(runs.problem)
  const matching = runs.items.filter((run) => run?.head_sha === sha && run.event === 'push' && run.head_branch === 'main' && Number.isSafeInteger(run.id))
  if (matching.length === 0) return closed(`ci.yml has no push run on main for ${sha}`)
  const run = matching.reduce((latest, candidate) => (candidate.id > latest.id ? candidate : latest))
  if (run.status !== 'completed' || run.conclusion !== 'success') return closed(`CI run ${run.id} is ${run.status}/${run.conclusion}`)
  let jobsText
  try {
    jobsText = api(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`)
  } catch (error) {
    return closed(`the CI job lookup for run ${run.id} failed: ${firstLine(error)}`)
  }
  const jobs = readList(jobsText, 'jobs', 'CI job list')
  if (jobs.problem) return closed(jobs.problem)
  const tests = jobs.items.filter((job) => job?.name === TEST_JOB)
  if (tests.length !== 1) return closed(`CI run ${run.id} has ${tests.length} jobs named ${TEST_JOB}, expected one`)
  const [test] = tests
  if (test.status !== 'completed' || test.conclusion !== 'success') return closed(`CI run ${run.id} job ${TEST_JOB} is ${test.status}/${test.conclusion}`)
  return { ci_green: true, reason: `CI run ${run.id} passed the ${TEST_JOB} job on ${sha}` }
}

// The same client scripts/rerun-starved-jobs.mjs uses; GH_TOKEN comes from the step's env.
function ghApi(path) {
  return execFileSync('gh', ['api', path], { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 })
}

function main() {
  const decision = decidePublishCiGate({ repo: process.env.GITHUB_REPOSITORY ?? '', sha: process.env.RELEASED_SHA ?? '', api: ghApi })
  console.log(`publish-ci-gate: ${decision.ci_green ? 'skipping the repeat test run' : 'running the full test suite'}: ${decision.reason}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ci_green=${decision.ci_green}\n`)
}

if (isMainModule(import.meta.url)) main()
