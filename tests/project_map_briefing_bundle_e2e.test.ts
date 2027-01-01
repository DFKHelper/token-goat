import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

import { makeBundleProject, runBundle } from './helpers/bundle.js'
import { removeTree } from './helpers/remove_tree.js'

// Provenance: the hook payload is the Agent shape the spawn tests use, and the commands are the shipped CLI verbs (`hook`, `worker start|stop`), read from src/cli.ts; no value is copied from the harness.
const SESSION = 'projmap-e2e-session'
const SAVED_WAIT_MS = 60_000

function spawnPayload(prompt: string): string {
  return JSON.stringify({ tool_name: 'Agent', tool_input: { prompt, description: 'Map' }, session_id: SESSION })
}

// Mirrors the platform branches of dataDir() in src/constants.ts (TOKEN_GOAT_DATA_DIR unset).
function shippedDataRoot(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') return path.join(env['LOCALAPPDATA'] as string, 'dfk-helper', 'token-goat')
  return path.join(env['XDG_DATA_HOME'] as string, 'token-goat')
}

// Resolves once a saved entry is in the cache folder: a directory watch wakes the check on each change, and the deadline only bounds a failure.
async function savedEntryAppears(cacheDir: string): Promise<void> {
  const saved = (): boolean =>
    fs.existsSync(cacheDir) && fs.readdirSync(cacheDir).some((name) => name.endsWith('.json') && !name.endsWith('.request.json'))
  if (saved()) return
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), SAVED_WAIT_MS)
  try {
    for await (const _change of fs.promises.watch(cacheDir, { signal: deadline.signal })) {
      if (saved()) return
    }
  } catch (error) {
    if (!deadline.signal.aborted) throw error
  } finally {
    clearTimeout(timer)
  }
  throw new Error(`no saved project map appeared in ${cacheDir} within ${SAVED_WAIT_MS} ms`)
}

describe('saved project map through the shipped bundle', () => {
  it('a spawn leaves a request, the worker saves the map, and the next spawn serves it', async () => {
    const { root, project, env } = makeBundleProject('tg-projmap-e2e-')
    const cacheDir = path.join(shippedDataRoot(env), 'cache', 'project-map-briefing')
    fs.writeFileSync(path.join(project, 'alpha.ts'), 'export function alphaFn() { return 1 }\n')
    try {
      // The worker stores no map built while nothing of the project is indexed, so the shipped `index` verb runs first (no daemon of its own: the test starts and stops the worker).
      const indexed = runBundle(['index', '.', '--walk'], { cwd: project, env: { ...env, TOKEN_GOAT_NO_WORKER_SPAWN: '1' }, timeout: 60000 })
      expect(indexed.status).toBe(0)
      const first =runBundle(['hook', 'pre_tool_use'], { cwd: project, env, input: spawnPayload('Map it.'), timeout: 60000 })
      expect(first.status).toBe(0)
      expect(first.stdout).toContain('No saved project map')
      const requests = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((name) => name.endsWith('.request.json')) : []
      expect(requests).toHaveLength(1)

      const started = runBundle(['worker', 'start'], { cwd: project, env, timeout: 60000 })
      expect(started.status).toBe(0)
      try {
        await savedEntryAppears(cacheDir)
        const saved = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json') && !name.endsWith('.request.json'))
        expect(saved).toHaveLength(1)
      } finally {
        runBundle(['worker', 'stop'], { cwd: project, env, timeout: 60000 })
      }

      const next = runBundle(['hook', 'pre_tool_use'], { cwd: project, env, input: spawnPayload('Map it again.'), timeout: 60000 })
      expect(next.status).toBe(0)
      expect(next.stdout).toContain('Files:')
      expect(next.stdout).not.toContain('No saved project map')
    } finally {
      removeTree(root)
    }
  })
})
