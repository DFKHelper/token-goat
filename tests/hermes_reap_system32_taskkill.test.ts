// Provenance: HAND-DERIVED (synthetic pid 424242 and a stub System32 folder; the driver replaces subprocess.run, so no taskkill runs).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { hermesPluginSourceUnpinned } from '../src/bridges/hermes_plugin.js'

const PYTHON = process.platform === 'win32' ? 'python' : 'python3'

// Loads the plugin, forces the no-job branch of _reap on a fake child, and prints the argv it would run.
const DRIVER = `import importlib.util, json, os, sys
plugin, system_root = sys.argv[1], sys.argv[2]
os.environ["SystemRoot"] = system_root
spec = importlib.util.spec_from_file_location("plugin_under_test", plugin)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
calls = []
class Done:
    returncode = 0
def fake_run(argv, **kwargs):
    calls.append(list(argv))
    return Done()
class FakeProc:
    pid = 424242
    def poll(self):
        return 0
    def wait(self, timeout=None):
        return 0
mod.subprocess.run = fake_run
os.killpg = lambda pgid, sig: calls.append(["killpg", pgid])
os.name = "nt"
mod._reap(FakeProc(), None)
print(json.dumps(calls))
`

const tempRoot = mkdtempSync(path.join(tmpdir(), 'tg-hermes-reap-'))
const pluginPath = path.join(tempRoot, 'plugin.py')
const driverPath = path.join(tempRoot, 'driver.py')
const systemRoot = path.join(tempRoot, 'Windows')
writeFileSync(pluginPath, hermesPluginSourceUnpinned())
writeFileSync(driverPath, DRIVER)
mkdirSync(path.join(systemRoot, 'System32'), { recursive: true })
writeFileSync(path.join(systemRoot, 'System32', 'taskkill.exe'), '')

function reapFirstArgv(root: string): string[] {
  const out = execFileSync(PYTHON, ['-I', driverPath, pluginPath, root], { encoding: 'utf8', timeout: 30_000 })
  const calls = JSON.parse(out) as string[][]
  return calls[0] ?? []
}

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('hermes _reap taskkill lookup when no job object was made', () => {
  it('runs taskkill from the absolute System32 path under SystemRoot', () => {
    expect(reapFirstArgv(systemRoot)).toEqual([path.join(systemRoot, 'System32', 'taskkill.exe'), '/T', '/F', '/PID', '424242'])
  })

  it('never runs a bare or relative taskkill name when SystemRoot is relative', () => {
    const argv = reapFirstArgv('relative-root')
    expect(argv[0]).toMatch(/System32[\\/]taskkill\.exe$/i)
    expect(argv[0]).not.toContain('relative-root')
  })
})
