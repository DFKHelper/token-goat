/** The hook folds a source read through tree-sitter, whose parse code a hook start does not load (tree_sitter_fold.ts). A fold that meets the unloaded code must end with the answer the eager import gave: the Read side loads and runs again, the shell side is warmed by postBashHandler through hooks_tree_sitter_warm.ts. Every row runs the registered handlers through runHook with the slot reset, as a fresh hook process has it. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { registerHook, runHook } from '../src/hook_registry.js'
import { postReadCut, postReadHandler } from '../src/hooks_read_post.js'
import '../src/relay.js'
import { readsTreeSitterSource } from '../src/hooks_tree_sitter_warm.js'
import { isTreeSitterAvailable, loadTreeSitterFold, resetTreeSitterFoldForTesting, throwIfTreeSitterNeeded, TreeSitterNeeded } from '../src/tree_sitter_fold.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
/** A fresh copy per run: served lines are remembered per file, so a second run on one file would be elided, not folded. */
let copies = 0
function freshCopy(): string {
  const rel = `big${copies++}.ts`
  writeFileSync(path.join(TMP, rel), SRC, 'utf-8')
  return rel
}
/** The answer with the copy's name removed, so two copies compare. */
function nameless(out: unknown, rel: string): string {
  return JSON.stringify(out).split(rel).join('F')
}
let TMP = ''
let SRC = ''

beforeAll(() => {
  TMP = mkdtempSync(nonTempPrefix('tg-lazy-fold-'))
  // HAND-DERIVED: any large source file with many declarations folds to a skeleton; this repo's own Read hook is one.
  SRC = readFileSync(path.join(REPO, 'src', 'read_commands.ts'), 'utf-8')
})

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  resetTreeSitterFoldForTesting()
})

afterEach(async () => {
  await loadTreeSitterFold()
})

/** The `cat -n` rendering the Read tool delivers, which is what the hook parses. */
function numbered(body: string): string {
  return body
    .split('\n')
    .map((l, i) => `${String(i + 1).padStart(6, ' ')}\t${l}`)
    .join('\n')
}

function readEvent(session: string, rel: string) {
  const file = path.join(TMP, rel)
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: session, raw: { cwd: TMP, tool_name: 'Read', tool_input: { file_path: file }, tool_response: numbered(SRC) } })
}

function bashEvent(session: string, toolName: 'Bash' | 'PowerShell', command: string) {
  return makeHookEvent({ eventName: 'post_tool_use', toolName, toolInput: { command }, sessionId: session, raw: { cwd: TMP, tool_name: toolName, tool_input: { command }, tool_response: { stdout: SRC, exitCode: 0 } } })
}

describe('the slot answers as tree-sitter-unavailable until the parse chunk loads', () => {
  it('notes a premature answer for a tree-sitter language and throws it once', () => {
    expect(isTreeSitterAvailable('typescript')).toBe(false)
    expect(() => throwIfTreeSitterNeeded()).toThrow(TreeSitterNeeded)
    expect(() => throwIfTreeSitterNeeded()).not.toThrow()
  })

  it('notes nothing for a language tree-sitter never parses', () => {
    expect(isTreeSitterAvailable('markdown')).toBe(false)
    expect(() => throwIfTreeSitterNeeded()).not.toThrow()
  })

  it('answers the parse chunk own answer once loaded', async () => {
    await loadTreeSitterFold()
    expect(isTreeSitterAvailable('typescript')).toBe(true)
    expect(() => throwIfTreeSitterNeeded()).not.toThrow()
  })
})

describe('a Read of a large source file folds the same with a lazy chunk as with a loaded one', () => {
  it('returns the skeleton the eager import gave', async () => {
    const [a, b] = [freshCopy(), freshCopy()]
    const lazy = await runHook(readEvent('lazy-read', a))
    resetTreeSitterFoldForTesting()
    await loadTreeSitterFold()
    const eager = await runHook(readEvent('eager-read', b))
    expect(JSON.stringify(eager)).toContain('Partial view')
    expect(nameless(lazy, a)).toBe(nameless(eager, b))
  })
})

describe('a shell dump of a large source file folds with a lazy chunk', () => {
  for (const toolName of ['Bash', 'PowerShell'] as const) {
    it(`${toolName} returns the skeleton the eager import gave`, async () => {
      const [a, b] = [freshCopy(), freshCopy()]
      const verb = toolName === 'Bash' ? 'cat' : 'Get-Content'
      const lazy = await runHook(bashEvent('lazy-sh', toolName, `${verb} ${a}`))
      resetTreeSitterFoldForTesting()
      await loadTreeSitterFold()
      const eager = await runHook(bashEvent('eager-sh', toolName, `${verb} ${b}`))
      expect(JSON.stringify(eager)).toContain('Partial view')
      expect(nameless(lazy, a)).toBe(nameless(eager, b))
    })
  }
})

describe('the shell warm test covers a pure read of a tree-sitter source file and nothing else', () => {
  it.each([
    ['cat big.ts', true],
    ['cd sub && cat big.ts', true],
    ['Get-Content big.ts', true],
    ['head -n 200 big.ts', true],
    ["sed -n '1,50p' big.ts", true],
    ['cat big.md', false],
    ['npm test', false],
    ['ls', false],
  ])('%s -> %s', (command, expected) => {
    expect(readsTreeSitterSource(command)).toBe(expected)
  })
})

describe('a TreeSitterNeeded that leaves a handler never leaves the hook', () => {
  it('runHook answers a pass, as if there were no fold', async () => {
    registerHook('post_tool_use', () => Promise.reject(new TreeSitterNeeded()), { toolName: 'LeakProbe' })
    const out = await runHook(makeHookEvent({ eventName: 'post_tool_use', toolName: 'LeakProbe', toolInput: {}, sessionId: 'leak', raw: { tool_name: 'LeakProbe', tool_input: {} } }))
    expect(out.hookType).toBe('pass')
  })

  it('a Read handler run on the unloaded slot throws it, and postReadCut turns that into the loaded answer', async () => {
    const rel = freshCopy()
    expect(() => postReadHandler(readEvent('leak-direct', rel))).toThrow(TreeSitterNeeded)
    const out = await postReadCut(readEvent('leak-cut', rel))
    expect(JSON.stringify(out)).toContain('Partial view')
  })
})
