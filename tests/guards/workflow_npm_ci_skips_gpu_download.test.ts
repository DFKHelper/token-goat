/** onnxruntime-node's install script downloads CUDA libraries from NuGet on Linux x64 unless ONNXRUNTIME_NODE_INSTALL is `skip`. CI never loads them, and a run went red when that host timed out in the middle of `npm ci`. FORMAT-DERIVED: the variable and its `skip` value come from node_modules/onnxruntime-node/script/install.js and install-utils.js. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { load as loadYaml } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { pinnedPopulation } from './population.js'

type Env = Record<string, unknown>
interface Workflow {
  env?: Env
  jobs?: Record<string, { env?: Env; steps?: { run?: string; env?: Env }[] }>
}

const workflowDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows')

/** Every step that installs the locked packages, with the value of the variable it would see: a step's env wins over its job's, which wins over the workflow's. */
function npmCiSteps(file: string, text: string): { where: string; value: unknown }[] {
  const workflow = loadYaml(text) as Workflow
  return Object.entries(workflow.jobs ?? {}).flatMap(([name, job]) =>
    (job.steps ?? [])
      .filter((step) => /\bnpm (?:ci|clean-install)\b/.test(step.run ?? ''))
      .map((step) => ({ where: `${file} ${name}`, value: { ...workflow.env, ...job.env, ...step.env }['ONNXRUNTIME_NODE_INSTALL'] })),
  )
}

describe('npm ci in a workflow downloads no GPU libraries', () => {
  it('every npm ci step sees ONNXRUNTIME_NODE_INSTALL=skip', () => {
    const steps = fs
      .readdirSync(workflowDir)
      .filter((f) => /\.ya?ml$/.test(f))
      .flatMap((f) => npmCiSteps(f, fs.readFileSync(path.join(workflowDir, f), 'utf8')))
    pinnedPopulation({ what: 'workflow steps that run npm ci', items: steps.map((s) => s.where), floor: 6, mustInclude: ['ci.yml lint', 'ci.yml test-linux'] })
    expect(steps.filter((s) => s.value !== 'skip').map((s) => s.where)).toEqual([])
  })

  it('a step without the setting is reported', () => {
    expect(npmCiSteps('x.yml', 'jobs:\n  a:\n    steps:\n      - run: npm ci\n')).toEqual([{ where: 'x.yml a', value: undefined }])
  })
})
