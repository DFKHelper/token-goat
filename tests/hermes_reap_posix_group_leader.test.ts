// Provenance: HAND-DERIVED. A fake leader stands in for token-goat (python -c prints and exits); the driver wraps os.killpg and records the leader's state when the group is signalled.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { hermesPluginSourceUnpinned } from '../src/bridges/hermes_plugin.js'

// Loads the plugin, records the group leader's state when _reap signals the group, then runs one hook round trip.
const DRIVER = `import importlib.util, json, os, sys
plugin = sys.argv[1]
spec = importlib.util.spec_from_file_location("plugin_under_test", plugin)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
seen = []
real_killpg = os.killpg
def probe(pgid, sig):
    try:
        state = os.waitid(os.P_PID, pgid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
        seen.append("leader unreaped" if state is not None else "leader running")
    except ChildProcessError:
        seen.append("leader reaped")
    real_killpg(pgid, sig)
os.killpg = probe
mod._command = lambda: [sys.executable, "-c", "print('{}')"]
mod._ask_token_goat({"hook": "probe"})
print(json.dumps(seen))
`

const tempRoot = mkdtempSync(path.join(tmpdir(), 'tg-hermes-group-'))
const pluginPath = path.join(tempRoot, 'plugin.py')
const driverPath = path.join(tempRoot, 'driver.py')
writeFileSync(pluginPath, hermesPluginSourceUnpinned())
writeFileSync(driverPath, DRIVER)

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('the POSIX process group is signalled while its leader is still an unreaped zombie', () => {
  // Skipped on Windows: a process group does not exist there; the job-object path has its own row in hermes_reap_system32_taskkill.test.ts.
  it.skipIf(process.platform === 'win32')('the leader is not reaped before killpg runs', () => {
    const out = execFileSync('python3', ['-I', driverPath, pluginPath], { encoding: 'utf8' })
    expect(JSON.parse(out), 'the group was signalled after its leader was reaped').toEqual(['leader unreaped'])
  })
})
