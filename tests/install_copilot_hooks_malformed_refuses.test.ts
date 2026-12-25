/** A malformed `token-goat.json` in a Copilot hooks directory must make `installCopilotHooksFile` refuse by naming the file, and leave its bytes as they are. Before this, the install rewrote the file with a backup, so a hand-edited or truncated hooks config was replaced without the user being told which file was refused. PROVENANCE: HAND-DERIVED. The malformed bytes are a truncated JSON object this test writes; the file name is the HOOKS_CONFIG_FILE constant the installer writes. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installCopilotHooksFile } from '../src/bridges/copilot_cli_install.js'
import { HOOKS_CONFIG_FILE } from '../src/bridges/copilot_hooks_owners.js'

let root: string
let hooksDir: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-copilot-malformed-')))
  hooksDir = path.join(root, 'hooks')
  fs.mkdirSync(hooksDir, { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a malformed hooks config is refused, not overwritten', () => {
  it('names the malformed file and leaves its bytes unchanged', () => {
    const configPath = path.join(hooksDir, HOOKS_CONFIG_FILE)
    const malformed = '{ "hooks": '
    fs.writeFileSync(configPath, malformed)

    expect(() => installCopilotHooksFile(hooksDir, 'copilot')).toThrow(HOOKS_CONFIG_FILE)

    expect(fs.readFileSync(configPath, 'utf8')).toBe(malformed)
  })
})
