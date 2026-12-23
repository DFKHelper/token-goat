import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { load as loadYaml } from 'js-yaml'
import { describe, expect, it } from 'vitest'

import { decideRerun, MAX_ATTEMPTS } from '../scripts/rerun-starved-jobs.mjs'

const workflows = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')

// CAPTURE: gh api repos/DFKHelper/token-goat/actions/runs/51281057907/attempts/1/jobs, 2026-12-23, reduced to the three fields the rule reads; a step is reduced to its name.
const STARVED = { name: 'test-macos (5)', conclusion: 'cancelled', steps: [] }
const PASSED = { name: 'test-macos (1)', conclusion: 'success', steps: [{ name: 'Set up job' }] }
const SUMMARY = { name: 'test', conclusion: 'failure', steps: [{ name: 'Set up job' }] }
const RUN = { conclusion: 'failure', head_sha: '00610db6a', run_attempt: 1 }

// HAND-DERIVED: a shard whose test step failed or that hit its own time limit has steps.
const TEST_FAILED = { name: 'test-linux (2)', conclusion: 'failure', steps: [{ name: 'Set up job' }] }
const TIMED_OUT = { name: 'test-macos (3)', conclusion: 'cancelled', steps: [{ name: 'Set up job' }] }

describe('rerun-starved-jobs', () => {
  it('re-runs a run whose only failures never got a runner', () => {
    expect(decideRerun(RUN, [PASSED, STARVED, SUMMARY], RUN.head_sha)).toEqual({ rerun: true, reason: 'no runner was free for: test-macos (5)' })
  })

  it.each([
    ['a test job that failed', TEST_FAILED],
    ['a job cancelled after it started', TIMED_OUT],
  ])('leaves the run alone when it also holds %s', (_label, job) => {
    const out = decideRerun(RUN, [STARVED, job, SUMMARY], RUN.head_sha)
    expect(out).toEqual({ rerun: false, reason: `a job failed on its own: ${job.name}` })
  })

  it('leaves a job list without steps data alone, since it does not prove the job never started', () => {
    expect(decideRerun(RUN, [{ name: 'test-macos (5)', conclusion: 'cancelled' }, SUMMARY], RUN.head_sha).rerun).toBe(false)
  })

  it('does not take a job that failed without steps for one that never got a runner', () => {
    const out = decideRerun(RUN, [{ name: 'test-linux (1)', conclusion: 'failure', steps: [] }, SUMMARY], RUN.head_sha)
    expect(out).toEqual({ rerun: false, reason: 'no job was left without a runner' })
  })

  it('leaves a run alone when only its summary failed', () => {
    expect(decideRerun(RUN, [PASSED, SUMMARY], RUN.head_sha)).toEqual({ rerun: false, reason: 'no job was left without a runner' })
  })

  it('does not count a skipped job as a failure of its own', () => {
    expect(decideRerun(RUN, [STARVED, { name: 'lint', conclusion: 'skipped', steps: [] }, SUMMARY], RUN.head_sha).rerun).toBe(true)
  })

  it('never revives a superseded run, a cancelled run, or one out of attempts', () => {
    const jobs = [STARVED, SUMMARY]
    expect(decideRerun(RUN, jobs, 'newer').reason).toBe('a newer commit is on the branch')
    expect(decideRerun({ ...RUN, conclusion: 'cancelled' }, jobs, RUN.head_sha).reason).toBe('the run ended as cancelled')
    expect(decideRerun({ ...RUN, run_attempt: MAX_ATTEMPTS }, jobs, RUN.head_sha).rerun).toBe(false)
    expect(decideRerun({ ...RUN, run_attempt: MAX_ATTEMPTS - 1 }, jobs, RUN.head_sha).rerun).toBe(true)
  })

  it('follows the CI workflow by its real name and its real summary job', () => {
    const ci = loadYaml(fs.readFileSync(path.join(workflows, 'ci.yml'), 'utf8')) as { name: string; jobs: Record<string, { if?: string; needs?: string[] }> }
    const rerun = loadYaml(fs.readFileSync(path.join(workflows, 'rerun-starved-jobs.yml'), 'utf8')) as { on: { workflow_run: { workflows: string[]; branches: string[] } }; concurrency: { group: string; 'cancel-in-progress': boolean }; jobs: { rerun: { if: string } } }
    expect(rerun.on.workflow_run.workflows).toEqual([ci.name])
    expect(rerun.on.workflow_run.branches).toEqual(['main'])
    expect(rerun.jobs.rerun.if).toBe("github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.event == 'push'")
    expect(rerun.concurrency).toEqual({ group: 'rerun-starved-${{ github.event.workflow_run.id }}', 'cancel-in-progress': false })
    expect(ci.jobs['test']?.needs).toContain('test-macos')
  })

  it('queues no more macOS shards at once than the account can run, so a waiting shard does not burn its queue time', () => {
    const ci = loadYaml(fs.readFileSync(path.join(workflows, 'ci.yml'), 'utf8')) as { jobs: Record<string, { strategy?: { 'max-parallel'?: number } }> }
    expect(ci.jobs['test-macos']?.strategy?.['max-parallel']).toBe(5)
  })
})
