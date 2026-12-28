/** On Copilot CLI no shell rewrite ships (its permission rules are unseen), so the capped wrapper never ran there and every inline interpreter file read was refused, costing a retry. The post hook already caps and recalls a long unwrapped result, so the read runs there while shortening and its generic filter are on. Every other host, and Copilot with shortening or the generic filter off, keeps the refusal. */
import fs from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

const _testConfigPath = tempConfigPath('tg-copilot-interp-config.toml')
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

import { invalidateConfigCache } from '../src/config.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { makeHookEvent } from './helpers/hook-event.js'

// FORMAT-DERIVED: the command is one of the refused reads described in the comment above cappedInterpreterRead (src/hooks_bash.ts); the event shape follows tests/bash_compress_rewrite.test.ts's Copilot rows (raw._tg_harness copilot_cli), whose capture is tests/fixtures/copilot_cli_1_0_88.
const READ = `python -c "import json;d=json.load(open('.selfimprove/targets.json'));print(d['targets'][0])"`

function run(command: string, harness: string) {
  return preBashHandler(makeHookEvent({ toolName: 'Bash', toolInput: { command }, sessionId: 'copilot-interp', agentId: undefined, raw: { tool_name: 'bash', tool_input: { command }, _tg_harness: harness } }))
}

describe('an inline interpreter file read on Copilot CLI', () => {
  const saved = { harness: process.env['TOKEN_GOAT_HARNESS_OVERRIDE'], compress: process.env['TOKEN_GOAT_BASH_COMPRESS'] }
  beforeEach(() => {
    fs.rmSync(_testConfigPath, { force: true })
    invalidateConfigCache()
  })
  afterEach(() => {
    if (saved.harness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = saved.harness
    if (saved.compress === undefined) delete process.env['TOKEN_GOAT_BASH_COMPRESS']
    else process.env['TOKEN_GOAT_BASH_COMPRESS'] = saved.compress
    fs.rmSync(_testConfigPath, { force: true })
    invalidateConfigCache()
  })

  it('runs unchanged while shortening and the generic filter are on', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    expect(run(READ, 'copilot_cli').hookType).toBe('pass')
  })

  it('is still refused with shortening off', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    expect(run(READ, 'copilot_cli').hookType).toBe('deny')
  })

  it('is still refused when the read switches shortening off in its own prefix', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    expect(run(`TOKEN_GOAT_BASH_COMPRESS=0 ${READ}`, 'copilot_cli').hookType).toBe('deny')
  })

  it('is still refused with the generic filter disabled, since the post hook would not shorten it', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    fs.writeFileSync(_testConfigPath, '[bash_compress]\ndisabled_filters = ["generic"]\n')
    invalidateConfigCache()
    expect(run(READ, 'copilot_cli').hookType).toBe('deny')
  })

  it('is still refused on a host whose shell rewrites never ship either (opencode)', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'opencode'
    expect(run(READ, 'opencode').hookType).toBe('deny')
  })
})
