import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { ROOT } from '../helpers/bundle.js'
import { pinnedPopulation } from './population.js'

const STUB_CALL = 'useStubbedHookSelftest()'

// Files whose rows keep the real self-test runner; the stand-in must not reach them.
const MUST_STAY_REAL = [
  'native_hook_conformance.test.ts',
  'hook_command_outdated_rewrite.test.ts',
  'install_hook_exec_form.test.ts',
  'install_unquotable_path_refusal.test.ts',
  'code_mode_install_on_failure.test.ts',
  'cmd_all_hosts_failure_continues.test.ts',
  'guard_version_and_shell.test.ts',
]
const MUST_STAY_REAL_PREFIXES = ['hook_selftest_', 'native_hook_install_e2e.']

// One install test per host that runs the real runner; each file must name its host.
const REAL_INSTALL_TEST: Record<string, string> = {
  claude: 'native_hook_install_e2e.claude.test.ts',
  codex: 'install_codex.test.ts',
  copilot: 'install_entry.test.ts',
  grok: 'install_grok.test.ts',
  kimi: 'native_hook_install_e2e.kimi.test.ts',
  gemini: 'install_gemini.test.ts',
  vscode: 'install_vscode_user_scope_instructions.test.ts',
}

const testsDir = path.join(ROOT, 'tests')

function source(name: string): string {
  return fs.readFileSync(path.join(testsDir, name), 'utf8')
}

describe('hook self-test stand-in scope', () => {
  it('never reaches a must-stay-real file', () => {
    const prefixed = pinnedPopulation({
      what: 'top-level test files',
      items: fs.readdirSync(testsDir).filter((name) => name.endsWith('.test.ts')),
      floor: 100,
    }).filter((name) => MUST_STAY_REAL_PREFIXES.some((p) => name.startsWith(p)))
    expect(prefixed.length).toBeGreaterThan(0)
    for (const name of [...MUST_STAY_REAL, ...prefixed]) expect(source(name), name).not.toContain(STUB_CALL)
  })

  it('leaves every host one install test that runs the real runner', () => {
    for (const [host, name] of Object.entries(REAL_INSTALL_TEST)) {
      expect(source(name), `${host}: ${name}`).not.toContain(STUB_CALL)
      expect(source(name).toLowerCase(), `${host}: ${name}`).toContain(host)
    }
  })
})
