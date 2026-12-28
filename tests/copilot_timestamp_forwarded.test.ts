/** The Copilot CLI payload's `timestamp` reaches the relay through both hook paths, so two installed copies can tell one event from the next. Provenance: CAPTURE, tests/fixtures/copilot_cli_1_0_88/C4a-006-userPromptSubmitted.json (PROVENANCE.tsv), whose `timestamp` is a number of milliseconds. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { HOOKS_SCRIPT_FILE, installCopilotHooksFile } from '../src/bridges/copilot_cli_install.js'
import { runAdapter } from '../src/hook_adapters.js'
import { copilotCapture } from './fixtures/copilot_cli_1_0_88.js'
import { tgIsolatedEnv } from './helpers/bundle.js'

let root = ''
let hooksDir = ''
let stubEntry = ''
let sink = ''

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-copilot-ts-')))
  hooksDir = path.join(root, 'hooks')
  installCopilotHooksFile(hooksDir, 'copilot')
  sink = path.join(root, 'stdin.json')
  stubEntry = path.join(root, 'stub-entry.mjs')
  // HAND-DERIVED: a stand-in for the CLI entry; the shim spawns it as `node entry hook <event>` and writes the canonical payload to its stdin.
  fs.writeFileSync(stubEntry, `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(sink)}, fs.readFileSync(0, 'utf8'))\nprocess.stdout.write('{}')\n`)
})

afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe('Copilot CLI timestamp forwarding', () => {
  it('forwards the number through the in-process adapter', async () => {
    const captured = copilotCapture('C4a-006-userPromptSubmitted', { proj: root })
    expect(typeof captured['timestamp']).toBe('number')
    let relayed: Record<string, unknown> = {}
    await runAdapter('copilot_cli', { event: 'userPromptSubmitted', input: JSON.stringify(captured) }, {
      early: () => 0,
      relay: async (_event, payload) => {
        relayed = (typeof payload === 'string' ? JSON.parse(payload) : payload) as Record<string, unknown>
        return '{}'
      },
    })
    expect(relayed['timestamp']).toBe(captured['timestamp'])
  })

  it('leaves the field out when the payload has no usable timestamp', async () => {
    const captured = copilotCapture('C4a-006-userPromptSubmitted', { proj: root })
    for (const bad of [undefined, null, '', Number.MAX_VALUE * 2, { a: 1 }]) {
      const input = JSON.stringify({ ...captured, timestamp: bad })
      let relayed: Record<string, unknown> = {}
      await runAdapter('copilot_cli', { event: 'userPromptSubmitted', input }, {
        early: () => 0,
        relay: async (_event, payload) => {
          relayed = (typeof payload === 'string' ? JSON.parse(payload) : payload) as Record<string, unknown>
          return '{}'
        },
      })
      expect(relayed['timestamp']).toBeUndefined()
    }
  })

  it('forwards the number through the installed shim', () => {
    const captured = copilotCapture('C4a-006-userPromptSubmitted', { proj: root })
    const res = spawnSync(process.execPath, [path.join(hooksDir, HOOKS_SCRIPT_FILE), 'userPromptSubmitted', stubEntry], {
      cwd: root,
      env: tgIsolatedEnv(root, { TOKEN_GOAT_HOME: root }),
      input: JSON.stringify(captured),
      encoding: 'utf8',
      timeout: 90_000,
    })
    expect(res.status, res.stderr).toBe(0)
    const seen = JSON.parse(fs.readFileSync(sink, 'utf8')) as Record<string, unknown>
    expect(seen['timestamp']).toBe(captured['timestamp'])
  })
})
