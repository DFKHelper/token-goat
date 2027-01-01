import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { builtinModules } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { load as loadYaml } from 'js-yaml'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { decidePublishCiGate } from '../scripts/publish-ci-gate.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO = 'owner/repo'
const SHA = '79bc670d8014c91b97e75dada9bda552dea9eebb'
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567'
const RUN_ID = 53060634953

// CAPTURE: gh api, ci.yml runs for head_sha=<SHA>, event=push, branch=main (PROVENANCE.tsv row).
const CAPTURED_RUNS_TEXT = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'gh_api', 'ci_runs_by_head_sha.json'), 'utf8')
// CAPTURE: gh api, jobs of run 53060634953 (PROVENANCE.tsv row).
const CAPTURED_JOBS_TEXT = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'gh_api', 'ci_run_jobs.json'), 'utf8')

interface RunRecord { id: number; head_sha: string; head_branch: string; event: string; status: string; conclusion: string | null }
interface RunsBody { total_count: number; workflow_runs: RunRecord[] }
interface JobRecord { name: string; status: string; conclusion: string | null }
interface JobsBody { total_count: number; jobs: JobRecord[] }

const RUNS: RunsBody = JSON.parse(CAPTURED_RUNS_TEXT)
const JOBS: JobsBody = JSON.parse(CAPTURED_JOBS_TEXT)

function firstRun(body: RunsBody): RunRecord {
  const run = body.workflow_runs[0]
  if (!run) throw new Error('the captured run list is empty')
  return run
}

function testJob(body: JobsBody): JobRecord {
  const job = body.jobs.find((j) => j.name === 'test')
  if (!job) throw new Error('the captured job list has no test job')
  return job
}

function runsText(edit: (body: RunsBody) => void): string {
  const body: RunsBody = structuredClone(RUNS)
  edit(body)
  return JSON.stringify(body)
}

function jobsText(edit: (body: JobsBody) => void): string {
  const body: JobsBody = structuredClone(JOBS)
  edit(body)
  return JSON.stringify(body)
}

function fakeApi(runs: string | Error, jobs: string | Error | undefined): { api: (requested: string) => string; calls: string[] } {
  const calls: string[] = []
  const api = (requested: string): string => {
    calls.push(requested)
    const answer = requested.includes('/jobs?') ? jobs : runs
    if (answer === undefined) throw new Error(`unexpected request: ${requested}`)
    if (answer instanceof Error) throw answer
    return answer
  }
  return { api, calls }
}

interface Row {
  name: string
  provenance: string
  repo?: string
  sha?: string
  runs: string | Error
  jobs?: string | Error
  expected: { ci_green: boolean; reason: RegExp }
}

const CAPTURE = 'CAPTURE: ci_runs_by_head_sha.json and ci_run_jobs.json, the gh api responses for run 53060634953'
const DERIVED = 'HAND-DERIVED: the CAPTURE pair with the one field named in the row changed'
const NO_PUSH_RUN = /no push run on main/

const rows: Row[] = [
  { name: 'green: the latest push run on main succeeded and its test job passed', provenance: CAPTURE, runs: CAPTURED_RUNS_TEXT, jobs: CAPTURED_JOBS_TEXT, expected: { ci_green: true, reason: /passed the test job/ } },
  { name: 'in progress: the run has not finished', provenance: DERIVED, runs: runsText((b) => { firstRun(b).status = 'in_progress'; firstRun(b).conclusion = null }), expected: { ci_green: false, reason: /is in_progress\/null/ } },
  { name: 'failed: the run concluded failure', provenance: DERIVED, runs: runsText((b) => { firstRun(b).conclusion = 'failure' }), expected: { ci_green: false, reason: /is completed\/failure/ } },
  { name: 'cancelled: the run concluded cancelled', provenance: DERIVED, runs: runsText((b) => { firstRun(b).conclusion = 'cancelled' }), expected: { ci_green: false, reason: /is completed\/cancelled/ } },
  { name: 'wrong sha: the only run is for another commit', provenance: DERIVED, runs: runsText((b) => { firstRun(b).head_sha = OTHER_SHA }), expected: { ci_green: false, reason: NO_PUSH_RUN } },
  { name: 'wrong event: the run was a pull_request run', provenance: DERIVED, runs: runsText((b) => { firstRun(b).event = 'pull_request' }), expected: { ci_green: false, reason: NO_PUSH_RUN } },
  { name: 'wrong branch: the run was pushed to a feature branch', provenance: DERIVED, runs: runsText((b) => { firstRun(b).head_branch = 'feature/ci-gate' }), expected: { ci_green: false, reason: NO_PUSH_RUN } },
  {
    name: 'latest wins: a newer run for the same commit is still in progress',
    provenance: DERIVED,
    runs: runsText((b) => { b.workflow_runs.push({ ...firstRun(b), id: RUN_ID + 1, status: 'in_progress', conclusion: null }); b.total_count = b.workflow_runs.length }),
    expected: { ci_green: false, reason: /CI run 53060634954 is in_progress\/null/ },
  },
  { name: 'empty list: no run at all for the commit', provenance: DERIVED, runs: runsText((b) => { b.workflow_runs = []; b.total_count = 0 }), expected: { ci_green: false, reason: NO_PUSH_RUN } },
  { name: 'empty answer: the runs response is blank', provenance: DERIVED, runs: '', expected: { ci_green: false, reason: /CI run list is not JSON/ } },
  { name: 'malformed JSON: the runs response is cut off', provenance: DERIVED, runs: '{"total_count":1,"workflow_runs":[', expected: { ci_green: false, reason: /CI run list is not JSON/ } },
  { name: 'unexpected shape: workflow_runs is an object', provenance: DERIVED, runs: '{"total_count":1,"workflow_runs":{}}', expected: { ci_green: false, reason: /CI run list has an unexpected shape/ } },
  { name: 'incomplete: the list holds one run of two', provenance: DERIVED, runs: runsText((b) => { b.total_count = 2 }), expected: { ci_green: false, reason: /CI run list is incomplete \(1 of 2\)/ } },
  { name: 'run lookup fails: the API request errors', provenance: DERIVED, runs: new Error('HTTP 502: Bad Gateway'), expected: { ci_green: false, reason: /CI run lookup failed: HTTP 502/ } },
  { name: 'job lookup fails: the jobs request errors', provenance: DERIVED, runs: CAPTURED_RUNS_TEXT, jobs: new Error('HTTP 502: Bad Gateway'), expected: { ci_green: false, reason: new RegExp(`CI job lookup for run ${RUN_ID} failed`) } },
  { name: 'missing test job: the run has no job named test', provenance: DERIVED, runs: CAPTURED_RUNS_TEXT, jobs: jobsText((b) => { b.jobs = b.jobs.filter((j) => j.name !== 'test'); b.total_count = b.jobs.length }), expected: { ci_green: false, reason: /has 0 jobs named test/ } },
  { name: 'duplicate test job: two jobs are named test', provenance: DERIVED, runs: CAPTURED_RUNS_TEXT, jobs: jobsText((b) => { b.jobs.push({ ...testJob(b) }); b.total_count = b.jobs.length }), expected: { ci_green: false, reason: /has 2 jobs named test/ } },
  { name: 'test job cancelled: the aggregate did not succeed', provenance: DERIVED, runs: CAPTURED_RUNS_TEXT, jobs: jobsText((b) => { testJob(b).conclusion = 'cancelled' }), expected: { ci_green: false, reason: /job test is completed\/cancelled/ } },
  { name: 'test job in progress: the aggregate has not finished', provenance: DERIVED, runs: CAPTURED_RUNS_TEXT, jobs: jobsText((b) => { testJob(b).status = 'in_progress'; testJob(b).conclusion = null }), expected: { ci_green: false, reason: /job test is in_progress\/null/ } },
  { name: 'malformed jobs JSON: the jobs response is cut off', provenance: DERIVED, runs: CAPTURED_RUNS_TEXT, jobs: '{"total_count":1,"jobs":[', expected: { ci_green: false, reason: /CI job list is not JSON/ } },
  { name: 'incomplete jobs: the list holds 37 jobs of 38', provenance: DERIVED, runs: CAPTURED_RUNS_TEXT, jobs: jobsText((b) => { b.total_count = b.jobs.length + 1 }), expected: { ci_green: false, reason: /CI job list is incomplete \(37 of 38\)/ } },
  { name: 'malformed commit: the sha is not a full hex commit', provenance: DERIVED, sha: 'not-a-sha', runs: CAPTURED_RUNS_TEXT, jobs: CAPTURED_JOBS_TEXT, expected: { ci_green: false, reason: /missing or malformed/ } },
  { name: 'malformed repository: more than one slash', provenance: DERIVED, repo: 'owner/repo/extra', runs: CAPTURED_RUNS_TEXT, jobs: CAPTURED_JOBS_TEXT, expected: { ci_green: false, reason: /missing or malformed/ } },
]

describe('publish CI gate decision', () => {
  it.each(rows)('$name', (row) => {
    const { api } = fakeApi(row.runs, row.jobs)
    const decision = decidePublishCiGate({ repo: row.repo ?? REPO, sha: row.sha ?? SHA, api })
    expect(decision.ci_green, row.provenance).toBe(row.expected.ci_green)
    expect(decision.reason).toMatch(row.expected.reason)
  })

  it('asks for the push runs of ci.yml on this commit, then for the jobs of the run it picked', () => {
    const { api, calls } = fakeApi(CAPTURED_RUNS_TEXT, CAPTURED_JOBS_TEXT)
    decidePublishCiGate({ repo: REPO, sha: SHA, api })
    expect(calls).toEqual([
      `repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${SHA}&event=push&branch=main&per_page=100`,
      `repos/${REPO}/actions/runs/${RUN_ID}/jobs?per_page=100`,
    ])
  })

  it('never asks GitHub about a commit or repository it cannot name', () => {
    const { api, calls } = fakeApi(CAPTURED_RUNS_TEXT, CAPTURED_JOBS_TEXT)
    expect(decidePublishCiGate({ repo: REPO, sha: 'not-a-sha', api }).ci_green).toBe(false)
    expect(decidePublishCiGate({ repo: 'owner/repo/extra', sha: SHA, api }).ci_green).toBe(false)
    expect(calls).toEqual([])
  })

  it('writes ci_green=false to GITHUB_OUTPUT, without calling GitHub, when the commit is malformed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-ci-gate-'))
    try {
      const output = path.join(dir, 'github_output')
      const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'publish-ci-gate.mjs')], {
        env: { ...process.env, GITHUB_REPOSITORY: REPO, RELEASED_SHA: 'not-a-sha', GITHUB_OUTPUT: output },
        encoding: 'utf8',
        timeout: 30_000,
      })
      expect(result.status, result.stderr).toBe(0)
      expect(fs.readFileSync(output, 'utf8')).toBe('ci_green=false\n')
      expect(result.stdout).toContain('running the full test suite')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes ci_green=false and exits 0 when gh is not on PATH', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-ci-gate-'))
    try {
      const output = path.join(dir, 'github_output')
      const bin = path.join(dir, 'bin')
      fs.mkdirSync(bin)
      const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_REPOSITORY: REPO, RELEASED_SHA: SHA, GITHUB_OUTPUT: output }
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === 'PATH') delete env[key]
      }
      env.PATH = bin
      const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'publish-ci-gate.mjs')], { env, encoding: 'utf8', timeout: 30_000 })
      expect(result.status, result.stderr).toBe(0)
      expect(fs.readFileSync(output, 'utf8')).toBe('ci_green=false\n')
      expect(result.stdout).toMatch(/running the full test suite: the CI run lookup failed/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

interface Step { id?: string; name?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; 'continue-on-error'?: boolean }
interface Job { permissions?: Record<string, string>; steps: Step[] }
interface WorkflowDoc { permissions?: Record<string, string>; jobs: Record<string, Job> }
interface CiDoc { jobs: Record<string, { needs?: string[] }> }

// Unchecked casts: js-yaml returns unknown; the shapes above are the ones these workflows are read for.
const PUBLISH = loadYaml(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'publish.yml'), 'utf8')) as WorkflowDoc
const CI = loadYaml(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')) as CiDoc

function buildJob(): Job {
  const job = PUBLISH.jobs.build
  if (!job) throw new Error('publish.yml has no build job')
  return job
}

describe('publish.yml only skips its repeat test run on the CI result', () => {
  it('grants actions: read to the build job alone, beside contents: read', () => {
    expect(buildJob().permissions).toEqual({ contents: 'read', actions: 'read' })
    expect(Object.entries(PUBLISH.jobs).filter(([, job]) => job.permissions?.actions !== undefined).map(([name]) => name)).toEqual(['build'])
    expect(PUBLISH.permissions).toEqual({ contents: 'read' })
  })

  it('runs the gate straight after the released-commit check, on the release route', () => {
    const steps = buildJob().steps
    const at = steps.findIndex((step) => step.id === 'ci_gate')
    expect(at, 'no ci_gate step in the build job').toBeGreaterThan(0)
    expect(steps[at - 1]?.name).toBe('Verify the released commit is on main')
    expect(steps[at]).toMatchObject({ if: "github.event_name == 'release'", 'continue-on-error': true, run: 'node scripts/publish-ci-gate.mjs' })
    expect(steps[at]?.env).toEqual({ RELEASED_SHA: '${{ github.sha }}', GH_TOKEN: '${{ github.token }}' })
  })

  it('runs the gate before the first step that runs npm', () => {
    const steps = buildJob().steps
    const setupNode = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node@'))
    const verify = steps.findIndex((step) => step.name === 'Verify the released commit is on main')
    const gate = steps.findIndex((step) => step.id === 'ci_gate')
    const firstNpm = steps.findIndex((step) => /\b(npm|npx)\b/.test(step.run ?? ''))
    expect(verify, 'the released-commit check must follow setup-node').toBeGreaterThan(setupNode)
    expect(gate, 'the gate must directly follow the released-commit check').toBe(verify + 1)
    expect(firstNpm, 'the first step that runs npm must come after the gate').toBeGreaterThan(gate)
  })

  it('keeps the build checkout from leaving the token in .git/config', () => {
    const checkout = buildJob().steps.find((step) => step.uses?.startsWith('actions/checkout@'))
    expect(checkout?.with).toMatchObject({ 'persist-credentials': false })
  })

  it('imports only Node built-ins and local files, all the way down', () => {
    const builtins = new Set<string>(builtinModules)
    const files = new Set([path.join(ROOT, 'scripts', 'publish-ci-gate.mjs')])
    const foreign: string[] = []
    // The Set's for-of also visits files added during the loop, so local imports are followed.
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8')
      for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
        const local = fileName.startsWith('./') || fileName.startsWith('../')
        if (local) files.add(path.resolve(path.dirname(file), fileName))
        else if (!fileName.startsWith('node:') && !builtins.has(fileName)) foreign.push(fileName)
      }
    }
    expect([...files].map((file) => path.basename(file))).toContain('is-main-module.mjs')
    expect(foreign, 'bare imports that are not Node built-ins').toEqual([])
  })

  it('runs the Test step unless the gate answered ci_green=true', () => {
    const tests = buildJob().steps.filter((step) => step.name === 'Test')
    expect(tests).toEqual([expect.objectContaining({ if: "steps.ci_gate.outputs.ci_green != 'true'", run: 'npm test' })])
  })

  it('runs the native build after Build and before the smoke test, with no condition', () => {
    const steps = buildJob().steps
    const build = steps.findIndex((step) => step.name === 'Build')
    const native = steps.findIndex((step) => step.run === 'node scripts/build-native.mjs')
    const smoke = steps.findIndex((step) => step.name === 'Tarball smoke test')
    expect(build, 'no Build step').toBeGreaterThanOrEqual(0)
    expect(native, 'no step runs scripts/build-native.mjs').toBeGreaterThan(build)
    expect(smoke, 'the smoke test needs the binary the native build writes').toBeGreaterThan(native)
    expect(steps[native]?.if, 'the native build must run when Test is skipped').toBeUndefined()
    expect(steps[native], 'a failed native build must stop the release').not.toHaveProperty('continue-on-error')
  })

  it('installs the Rust toolchain before the native build, with no condition', () => {
    const steps = buildJob().steps
    const rust = steps.findIndex((step) => step.name === 'Install the pinned Rust toolchain')
    const native = steps.findIndex((step) => step.run === 'node scripts/build-native.mjs')
    expect(rust, 'no Rust toolchain step').toBeGreaterThanOrEqual(0)
    expect(native, 'the Rust toolchain must come before the native build').toBeGreaterThan(rust)
    expect(steps[rust]?.if, 'the Rust toolchain step must run when Test is skipped').toBeUndefined()
  })

  it('keeps the ci.yml test job the gate reads as the aggregate of the platform shards', () => {
    expect(CI.jobs.test?.needs).toEqual(expect.arrayContaining(['test-linux', 'test-windows', 'test-macos']))
  })
})
