/** The pre-edit callers note, driven through the real pre-tool handler (hooks_write.ts) against a project indexed by the real parser. Fixtures are HAND-DERIVED: small TypeScript sources whose call sites and line numbers are counted by hand here, independent of the code under test. The payload keys (file_path, old_string, new_string, edits) are the Claude Code Edit and MultiEdit tool inputs, as the existing hooks_write tests build them. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  const real = original['recordStat'] as (...args: unknown[]) => void
  return { ...original, recordStat: vi.fn((...args: unknown[]) => real(...args)) }
})

const { preWriteRewriteHandler } = await import('../src/hooks_write.js')
const { recordStat } = await import('../src/stats.js')
const { indexFileSync } = await import('../src/parser.js')
const { normalizePath } = await import('../src/paths.js')
const { invalidateConfigCache } = await import('../src/config.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { registerHook } = await import('../src/hook_registry.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')
const { MAX_HINT_CALLERS } = await import('../src/edit_callers_hint.js')
const { runAdapter } = await import('../src/hook_adapters.js')
const { relayInProcess } = await import('../src/relay.js')

let root = ''
let seq = 0

/** A fresh name per row: the once-per-session record is process-wide, so rows must not share a (file, symbol) key. */
function freshName(): string {
  seq++
  return 'zzEc' + seq + 'x' + Math.random().toString(36).slice(2, 8)
}

function put(rel: string, text: string): string {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  indexFileSync(normalizePath(full))
  return full
}

function signature(name: string): string {
  return 'export function ' + name + '(amount: number): number {'
}

/** lib.ts defines `name` (signature on line 1, body on line 2); use.ts calls it on line 2. */
function project(name: string): { lib: string; use: string } {
  const lib = put('lib.ts', signature(name) + '\n  return amount * 2\n}\n')
  const use = put('use.ts', "import { " + name + " } from './lib'\nexport const total = " + name + '(3)\n')
  return { lib, use }
}

function edit(file: string, oldString: string, newString: string, tool: 'Edit' | 'MultiEdit' | 'Write' = 'Edit', replaceAll = false) {
  const toolInput = tool === 'MultiEdit'
    ? { file_path: file, edits: [{ old_string: oldString, new_string: newString, replace_all: replaceAll }] }
    : tool === 'Write'
      ? { file_path: file, content: newString }
      : { file_path: file, old_string: oldString, new_string: newString, replace_all: replaceAll }
  return makeHookEvent({ eventName: 'pre_tool_use', toolName: tool, toolInput, raw: { cwd: root }, sessionId: 'edit-callers' })
}

function hintStats(): number {
  return vi.mocked(recordStat).mock.calls.filter((c) => c[0] === 'edit_callers_hint').length
}

/** Two functions sharing a parameter list: one replace_all rewrites both signatures; use.ts calls each. */
function twoSignatures(): { lib: string; first: string; second: string } {
  const first = freshName()
  const second = freshName()
  const lib = put('lib.ts', signature(first) + '\n  return amount * 2\n}\n' + signature(second) + '\n  return amount * 3\n}\n')
  put('use.ts', "import { " + first + ", " + second + " } from './lib'\nexport const total = " + first + '(3) + ' + second + '(3)\n')
  return { lib, first, second }
}

// HAND-DERIVED: Copilot edit args per src/hooks_cli.ts; replace-all key unverified, rows use both spellings.
async function copilotEditContext(file: string, oldStr: string, newStr: string, extra: Record<string, unknown>, asString: boolean): Promise<string> {
  const toolArgs: Record<string, unknown> = { path: file, old_str: oldStr, new_str: newStr, ...extra }
  const input = JSON.stringify({ sessionId: 'edit-callers-copilot', workingDirectory: root, toolName: 'edit', toolArgs: asString ? JSON.stringify(toolArgs) : toolArgs })
  // The relay the hook server hands the adapter, as tests/copilot_adapter_view_shrink.test.ts builds it.
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, harnessWaitMs) => relayInProcess(event, payload, harnessWaitMs) })
  expect(result.exit).toBe(0)
  const context = result.stdout === '' ? undefined : (JSON.parse(result.stdout) as { additionalContext?: unknown }).additionalContext
  return typeof context === 'string' ? context : ''
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-editcallers-'))
  fs.writeFileSync(path.join(root, 'package.json'), '{}\n')
  clearModuleCaches()
  // clearModuleCaches empties the hook registry, so the Copilot relay needs the Edit handler back.
  registerHook('pre_tool_use', preWriteRewriteHandler, { toolName: 'Edit' })
  vi.mocked(recordStat).mockClear()
  delete process.env['TOKEN_GOAT_EDIT_CALLERS']
  invalidateConfigCache()
})

afterEach(() => {
  delete process.env['TOKEN_GOAT_EDIT_CALLERS']
  invalidateConfigCache()
  clearModuleCaches()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('edit callers hint', () => {
  it('names the callers and the refs command when an Edit changes a signature line', async () => {
    const name = freshName()
    const { lib } = project(name)
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: number, tax: number): number {'))
    expect(out.hookType).toBe('context')
    const text = out.hookType === 'context' ? out.context : ''
    expect(text).toContain('`' + name + '`')
    expect(text).toContain('use.ts:2')
    expect(text).toContain('token-goat refs "lib.ts::' + name + '" --callers')
    expect(hintStats()).toBe(1)
    expect(vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'edit_callers_hint')?.slice(1, 3)).toEqual([0, 0])
  })

  it('fires for a MultiEdit that changes the signature line', async () => {
    const name = freshName()
    const { lib } = project(name)
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {', 'MultiEdit'))
    expect(out.hookType).toBe('context')
  })

  it('names at most MAX_HINT_CALLERS call sites and says there are others', async () => {
    const name = freshName()
    const { lib } = project(name)
    for (let i = 0; i < MAX_HINT_CALLERS + 2; i++) put('caller' + i + '.ts', 'export const v' + i + ' = ' + name + '(' + i + ')\n')
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    const text = out.hookType === 'context' ? out.context : ''
    expect((text.match(/caller\d\.ts:1/g) ?? []).length).toBe(MAX_HINT_CALLERS)
    expect(text).toContain('and others')
  })

  it('says nothing for a body-only edit', async () => {
    const name = freshName()
    const { lib } = project(name)
    const out = await preWriteRewriteHandler(edit(lib, '  return amount * 2', '  return amount * 3'))
    expect(out.hookType).toBe('pass')
    expect(hintStats()).toBe(0)
  })

  it('says nothing when an edit spans the signature but leaves its line as it was', async () => {
    const name = freshName()
    const { lib } = project(name)
    const out = await preWriteRewriteHandler(edit(lib, signature(name) + '\n  return amount * 2', signature(name) + '\n  return amount * 5'))
    expect(out.hookType).toBe('pass')
  })

  it('says nothing when the index is stale', async () => {
    const name = freshName()
    const { lib } = project(name)
    fs.appendFileSync(lib, '// changed after indexing\n')
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    expect(out.hookType).toBe('pass')
  })

  it('says nothing when the name is defined in more than one place', async () => {
    const name = freshName()
    const { lib } = project(name)
    put('other.ts', signature(name) + '\n  return 1\n}\n')
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    expect(out.hookType).toBe('pass')
  })

  it('says nothing when no other file calls the symbol', async () => {
    const name = freshName()
    const lib = put('solo.ts', signature(name) + '\n  return ' + name + '(amount - 1)\n}\n')
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    expect(out.hookType).toBe('pass')
  })

  it('is off when hints.edit_callers is off', async () => {
    const name = freshName()
    const { lib } = project(name)
    process.env['TOKEN_GOAT_EDIT_CALLERS'] = '0'
    invalidateConfigCache()
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    expect(out.hookType).toBe('pass')
    expect(hintStats()).toBe(0)
  })

  // Mutation: make markHintShown a no-op in the module and the second call below returns context, so 'pass' goes red.
  it('raises the same symbol once per session', async () => {
    const name = freshName()
    const { lib } = project(name)
    const first = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    expect(first.hookType).toBe('context')
    const second = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: string): number {'))
    expect(second.hookType).toBe('pass')
    expect(hintStats()).toBe(1)
  })

  it('says nothing for a Write', async () => {
    const name = freshName()
    const { lib } = project(name)
    const out = await preWriteRewriteHandler(edit(lib, '', 'export function ' + name + '(amount: bigint): number {\n  return 1\n}\n', 'Write'))
    expect(out.hookType).toBe('pass')
    expect(hintStats()).toBe(0)
  })

  it('says nothing when the edit starts mid-line after the signature and leaves the signature as it was', async () => {
    const name = freshName()
    const { lib } = project(name)
    const out = await preWriteRewriteHandler(edit(lib, '{\n  return amount * 2', '{\n  return amount * 3'))
    expect(out.hookType).toBe('pass')
    expect(hintStats()).toBe(0)
  })

  it('fires for an edit that starts mid-line and changes the parameter list on the signature line', async () => {
    const name = freshName()
    const { lib } = project(name)
    const out = await preWriteRewriteHandler(edit(lib, 'amount: number)', 'amount: bigint)'))
    expect(out.hookType).toBe('context')
  })

  it('says nothing for an edit in a CRLF file that ends on an unchanged signature line', async () => {
    const name = freshName()
    const lib = put('crlf.ts', 'export const first = 1\r\n' + signature(name) + '\r\n  return amount * 2\r\n}\r\n')
    put('crlfuse.ts', "import { " + name + " } from './crlf'\r\nexport const total = " + name + '(3)\r\n')
    const out = await preWriteRewriteHandler(edit(lib, 'first = 1\r\n' + signature(name), 'first = 2\r\n' + signature(name)))
    expect(out.hookType).toBe('pass')
    expect(hintStats()).toBe(0)
  })

  it('fires for a signature edit in a CRLF file', async () => {
    const name = freshName()
    const lib = put('crlf.ts', signature(name) + '\r\n  return amount * 2\r\n}\r\n')
    put('crlfuse.ts', "import { " + name + " } from './crlf'\r\nexport const total = " + name + '(3)\r\n')
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    expect(out.hookType).toBe('context')
  })

  it('says nothing when the old_string occurs twice, since the Edit tool refuses it', async () => {
    const name = freshName()
    const lib = put('twice.ts', signature(name) + '\n  return amount * 2\n}\n' + signature(name) + '\n  return 1\n}\n')
    put('twiceuse.ts', "import { " + name + " } from './twice'\n" + name + '(3)\n')
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    expect(out.hookType).toBe('pass')
  })

  it('fires for a MultiEdit whose second edit changes the signature line', async () => {
    const name = freshName()
    const { lib } = project(name)
    const event = makeHookEvent({
      eventName: 'pre_tool_use',
      toolName: 'MultiEdit',
      toolInput: {
        file_path: lib,
        edits: [
          { old_string: '  return amount * 2', new_string: '  return amount * 3' },
          { old_string: signature(name), new_string: 'export function ' + name + '(amount: bigint): number {' },
        ],
      },
      raw: { cwd: root },
      sessionId: 'edit-callers',
    })
    const out = await preWriteRewriteHandler(event)
    expect(out.hookType).toBe('context')
  })

  it('finds the outside callers when the defining file holds more references than the scan reads', async () => {
    const name = freshName()
    const calls = Array.from({ length: 520 }, (_, i) => 'export const s' + i + ' = ' + name + '(' + i + ')').join('\n')
    const lib = put('lib.ts', signature(name) + '\n  return amount * 2\n}\n' + calls + '\n')
    put('use.ts', "import { " + name + " } from './lib'\nexport const total = " + name + '(3)\n')
    const out = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    const text = out.hookType === 'context' ? out.context : ''
    expect(text).toContain('use.ts:2')
    expect(text).toContain('has 1 caller ')
  })

  it('raises a symbol once however the path is spelled', async () => {
    const name = freshName()
    const { lib } = project(name)
    const first = await preWriteRewriteHandler(edit(lib, signature(name), 'export function ' + name + '(amount: bigint): number {'))
    expect(first.hookType).toBe('context')
    const respelled = lib.split(path.sep).join('/')
    const second = await preWriteRewriteHandler(edit(respelled, signature(name), 'export function ' + name + '(amount: string): number {'))
    expect(second.hookType).toBe('pass')
  })

  it('names the callers of each signature line a replace_all Edit rewrites', async () => {
    const { lib, first, second } = twoSignatures()
    const out = await preWriteRewriteHandler(edit(lib, '(amount: number): number {', '(amount: bigint): number {', 'Edit', true))
    expect(out.hookType).toBe('context')
    const text = out.hookType === 'context' ? out.context : ''
    expect(text).toContain('`' + first + '`')
    expect(text).toContain('`' + second + '`')
  })

  it('names the callers of each signature line a replace_all MultiEdit rewrites', async () => {
    const { lib, first, second } = twoSignatures()
    const out = await preWriteRewriteHandler(edit(lib, '(amount: number): number {', '(amount: bigint): number {', 'MultiEdit', true))
    expect(out.hookType).toBe('context')
    const text = out.hookType === 'context' ? out.context : ''
    expect(text).toContain('`' + first + '`')
    expect(text).toContain('`' + second + '`')
  })

  it('names the callers of each signature line a Copilot CLI replace_all edit rewrites, toolArgs as an object', async () => {
    const { lib, first, second } = twoSignatures()
    const text = await copilotEditContext(lib, '(amount: number): number {', '(amount: bigint): number {', { replace_all: true }, false)
    expect(text).toContain('`' + first + '`')
    expect(text).toContain('`' + second + '`')
  })

  it('names the callers of each signature line a Copilot CLI replaceAll edit rewrites, toolArgs as a JSON string', async () => {
    const { lib, first, second } = twoSignatures()
    const text = await copilotEditContext(lib, '(amount: number): number {', '(amount: bigint): number {', { replaceAll: true }, true)
    expect(text).toContain('`' + first + '`')
    expect(text).toContain('`' + second + '`')
  })

  it('carries the callers note for a single-match Copilot CLI edit of a signature (control)', async () => {
    const name = freshName()
    const { lib } = project(name)
    const text = await copilotEditContext(lib, signature(name), 'export function ' + name + '(amount: bigint): number {', {}, true)
    expect(text).toContain('`' + name + '`')
  })

  it('says nothing when a replace_all Edit rewrites only body lines', async () => {
    const first = freshName()
    const second = freshName()
    const lib = put('lib.ts', signature(first) + '\n  return amount * 2\n}\n' + signature(second) + '\n  return amount * 2\n}\n')
    put('use.ts', "import { " + first + ", " + second + " } from './lib'\nexport const total = " + first + '(3) + ' + second + '(3)\n')
    const out = await preWriteRewriteHandler(edit(lib, '  return amount * 2', '  return amount * 3', 'Edit', true))
    expect(out.hookType).toBe('pass')
    expect(hintStats()).toBe(0)
  })
})

describe('edit callers hint on a replace_all with thousands of matches', () => {
  // HAND-DERIVED: work is counted as the characters handed to String.prototype.split, so the check holds on any machine speed.
  it('splits text in proportion to the file once, not once per match', async () => {
    const name = freshName()
    const filler = '  // filler line\n'.repeat(4000)
    const lib = put('lib.ts', signature(name) + '\n' + filler + '}\n')
    put('use.ts', "import { " + name + " } from './lib'\nexport const total = " + name + '(3)\n')
    const fileLength = fs.readFileSync(lib, 'utf8').length
    const realSplit = String.prototype.split
    let splitChars = 0
    const spy = vi.spyOn(String.prototype, 'split').mockImplementation(function (this: string, ...args: Parameters<typeof realSplit>) {
      splitChars += this.length
      return realSplit.apply(this, args)
    } as typeof String.prototype.split)
    try {
      await preWriteRewriteHandler(edit(lib, '// filler line', '// other line', 'Edit', true))
    } finally {
      spy.mockRestore()
    }
    expect(splitChars).toBeLessThan(fileLength * 10)
  })
})
