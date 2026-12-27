/** Judgements the Bash hooks make about which shell and folder a command runs in, and which lines they refuse or advise on. Fixture provenance: HAND-DERIVED, each command is a line a model types, and the expected folder or verdict is computed from shell semantics (PowerShell `Set-Location` moves the folder like `cd`; `find -mtime` is a test beside `-name`; `grep A | grep B` keeps lines holding both A and B, which `rg -e A -e B` does not). */
import * as path from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { cdPrefixCwd, commandRunDir, resolveCdHintPath } from '../src/hooks_bash_commands.js'
import { resolveIndexPath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'

beforeEach(() => {
  clearModuleCaches()
})

function bashEvent(command: string, cwd = path.resolve('.')): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: { command } }
  return { eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: `s-shell-folder-${process.pid}`, agentId: undefined, raw }
}

describe('a PowerShell Set-Location head moves the folder a read is judged in', () => {
  const cwd = path.resolve('proj')
  const sub = resolveIndexPath('sub', cwd)

  it.each(['Set-Location sub; cat x.ts', 'sl sub; cat x.ts', 'Set-Location "sub"\ncat x.ts', 'cd sub && cat x.ts', 'cd sub; cat x.ts'])('%s runs in sub', (cmd) => {
    expect(cdPrefixCwd(cmd, cwd)).toBe(sub)
    expect(commandRunDir(cmd, cwd)).toBe(sub)
    expect(resolveCdHintPath(cmd, 'x.ts', cwd)).toBe(resolveIndexPath('x.ts', sub))
  })

  it('a command with no location head stays in the folder it started in', () => {
    expect(cdPrefixCwd('cat x.ts', cwd)).toBe(cwd)
    expect(commandRunDir('cat x.ts', null)).toBeNull()
  })

  it('a location head later in the line is not a prefix', () => {
    expect(cdPrefixCwd('cat x.ts; Set-Location sub', cwd)).toBe(cwd)
  })
})

describe('find | xargs grep -l', () => {
  it('is still refused when -name and -type are the only tests', () => {
    const r = preBashHandler(bashEvent("find . -name '*.ts' -type f | xargs grep -l TODO"))
    expect(r.hookType).toBe('deny')
  })

  it('is still refused for a bare find with no test', () => {
    expect(preBashHandler(bashEvent('find src | xargs grep -l TODO')).hookType).toBe('deny')
  })

  it.each(['find . -mtime -1 | xargs grep -l TODO', 'find . -name "*.ts" -newer stamp | xargs grep -l TODO', 'find . -type f -size +1M | xargs grep -l TODO', 'find . -name "*.ts" -o -name "*.js" | xargs grep -l TODO'])('lets %s pass the deny', (cmd) => {
    expect(preBashHandler(bashEvent(cmd)).hookType).not.toBe('deny')
  })
})

describe('grep A | grep B', () => {
  it.each(['grep -rn "foo" . | grep "bar"', 'rg "foo" | grep "bar"'])('%s draws no rg -e suggestion', (cmd) => {
    const r = preBashHandler(bashEvent(cmd))
    const text = r.hookType === 'context' ? r.context : r.hookType === 'deny' ? r.message : ''
    expect(text).not.toContain('rg -e')
  })

  it('a grep piped to something else still passes untouched', () => {
    expect(preBashHandler(bashEvent('grep "foo" file.txt | wc -l')).hookType).toBe('pass')
  })
})
