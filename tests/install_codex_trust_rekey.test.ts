// Provenance: the token-goat command text comes from codexHookCommandFor, the writer the previous release ran, so the stale group is a real legacy shape. The user hook and its trusted_hash value are test-authored, standing in for what Codex stored for them.
import * as fs from 'node:fs'
import * as path from 'node:path'
import type * as NodeOs from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// vi.mock is hoisted -- point `~` at an isolated temp dir so the install never touches the real `~/.codex/`.
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})
import * as os from 'node:os'
import { parse, stringify } from 'smol-toml'
import { codexConfigPath, codexHookCommandFor, codexHookScriptPath, installCodex, uninstallCodex } from '../src/bridges/codex_install.js'

interface TrustEntry {
  trusted_hash?: string
}
interface ConfigShape {
  hooks: {
    PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command: string }> }>
    state?: Record<string, TrustEntry>
  }
}

const USER_TRUST = 'user-trust-hash'
let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-trust-rekey-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(TMP)
})

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

function readShape(): ConfigShape {
  return parse(fs.readFileSync(codexConfigPath(), 'utf8')) as unknown as ConfigShape
}

function writeShape(shape: ConfigShape): void {
  fs.mkdirSync(path.dirname(codexConfigPath()), { recursive: true })
  fs.writeFileSync(codexConfigPath(), stringify(shape as unknown as Record<string, unknown>))
}

describe('a Codex install keeps a user hook trusted when it moves the user hook group', () => {
  it('moves the trust entry with the user group when a stale token-goat group ahead of it is removed', () => {
    const legacy = codexHookCommandFor(codexHookScriptPath(), 'pre_tool_use')
    const cfg = codexConfigPath()
    writeShape({
      hooks: {
        PreToolUse: [
          { matcher: 'legacy-matcher', hooks: [{ command: legacy }] },
          { matcher: 'user-tool', hooks: [{ command: 'echo mine' }] },
        ],
        state: { [`${cfg}:pre_tool_use:1:0`]: { trusted_hash: USER_TRUST } },
      },
    } as ConfigShape)

    installCodex()

    const shape = readShape()
    const groups = shape.hooks.PreToolUse ?? []
    expect(groups.findIndex((g) => g.matcher === 'user-tool')).toBe(0)
    expect(shape.hooks.state?.[`${cfg}:pre_tool_use:0:0`]?.trusted_hash).toBe(USER_TRUST)

    uninstallCodex()

    const left = readShape()
    expect((left.hooks.PreToolUse ?? []).map((g) => g.matcher)).toEqual(['user-tool'])
    expect(left.hooks.state?.[`${cfg}:pre_tool_use:0:0`]?.trusted_hash).toBe(USER_TRUST)
  })

  it('leaves a user group trusted at its own index when no token-goat group ahead of it moves', () => {
    const cfg = codexConfigPath()
    installCodex()
    const shape = readShape()
    const groups = shape.hooks.PreToolUse ?? []
    const userIndex = groups.length
    groups.push({ matcher: 'user-tool', hooks: [{ command: 'echo mine' }] })
    shape.hooks.state = { ...shape.hooks.state, [`${cfg}:pre_tool_use:${userIndex}:0`]: { trusted_hash: USER_TRUST } }
    writeShape(shape)

    installCodex()

    const after = readShape()
    expect(after.hooks.PreToolUse?.[userIndex]?.matcher).toBe('user-tool')
    expect(after.hooks.state?.[`${cfg}:pre_tool_use:${userIndex}:0`]?.trusted_hash).toBe(USER_TRUST)
  })
})
