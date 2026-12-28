import { spawnOwned } from '../../src/process_tree.js'

// Runs one owned child to its close event and returns its status and both captured streams, so a row can await two independent children together. The promise settles only at close (or on a spawn error), and the child's leftover descendants are ended at close. The tree is ended by spawnOwned at this process's exit when a timed-out test abandons the promise, so no child outlives the test run.
export function spawnCaptured(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const owned = spawnOwned(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    owned.child.stdout?.setEncoding('utf8')
    owned.child.stderr?.setEncoding('utf8')
    owned.child.stdout?.on('data', (chunk: string) => { stdout += chunk })
    owned.child.stderr?.on('data', (chunk: string) => { stderr += chunk })
    owned.child.on('error', (err) => { owned.kill(); reject(err) })
    owned.child.on('close', (status, signal) => { owned.endLeftovers(); resolve({ status, signal, stdout, stderr }) })
  })
}
