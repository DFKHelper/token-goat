/** The built hook folds a whole-file source read from a cold start, through every way into it: `token-goat hook`, the in-process `token-goat-hook.mjs` library, and the resident hook server, each for a Claude Code Read, a Claude Code `cat`, and the Copilot CLI spelling of both. The parse code is loaded on first need (tree_sitter_fold.ts), and the bundle once folded nothing because the handler that loads it ran after the one that folds. A source-level test cannot see that: the order in the bundle is decided by how the build groups modules into chunks. The `token-goat hook` row for a Claude Code `cat` is tests/bash_structural_fold.test.ts's own bundle row and is not repeated here. FIXTURE PROVENANCE The payload file is CAPTURE: this repository's own `src/read_commands.ts`, copied byte-for-byte. The Claude Code payload keys are CAPTURE (tests/bash_structural_fold.test.ts). The Copilot CLI spelling is FORMAT-DERIVED from src/hook_adapters.ts (copilotRun: tool name `bash` or `view`, the result as one string) and from src/hooks_read_post.ts (Copilot CLI's view text never carries line numbers) and src/copilot_tool_names.ts. The must-not-drop list is HAND-DERIVED: every line that begins `export function`. */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BUNDLE, HOOK_BUNDLE, ROOT, tgIsolatedEnv } from './helpers/bundle.js'
import { registerHookServerCleanup, relay, sandbox, startServer, waitForSlots } from './helpers/hook_server_sandbox.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

registerHookServerCleanup()

const PARTIAL_VIEW = 'Partial view: this '
type Kind = 'claude-read' | 'claude-cat' | 'copilot-view' | 'copilot-cat'
type Entry = 'token-goat hook' | 'token-goat-hook.mjs' | 'hook server'

let TMP = ''
let PROJ = ''
let SRC = ''
let RUNNER = ''
let copies = 0

beforeAll(() => {
  TMP = mkdtempSync(path.join(tmpdir(), 'tg-bundle-fold-'))
  PROJ = mkdtempSync(nonTempPrefix('tg-bundle-fold-'))
  mkdirSync(path.join(TMP, 'home'), { recursive: true })
  SRC = readFileSync(path.join(ROOT, 'src', 'read_commands.ts'), 'utf-8')
  RUNNER = path.join(TMP, 'run_in_process.mjs')
  writeFileSync(
    RUNNER,
    [
      'import { pathToFileURL } from "node:url"',
      'const lib = await import(pathToFileURL(process.argv[2]).href)',
      'let input = ""',
      'for await (const chunk of process.stdin) input += chunk',
      'const out = await lib.relayInProcess("post_tool_use", JSON.parse(input))',
      'process.stdout.write(out, () => process.exit(0))',
      '',
    ].join('\n'),
  )
})

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true })
  rmSync(PROJ, { recursive: true, force: true })
})

/** A fresh copy per row: served lines are remembered per file and session, so a second row on one file would be elided, not folded. */
function freshCopy(): string {
  const rel = `big${copies++}.ts`
  copyFileSync(path.join(ROOT, 'src', 'read_commands.ts'), path.join(PROJ, rel))
  return rel
}

function numbered(body: string): string {
  return body
    .split('\n')
    .map((l, i) => `${String(i + 1).padStart(6, ' ')}\t${l}`)
    .join('\n')
}

function payloadFor(kind: Kind, rel: string, session: string): Record<string, unknown> {
  const file = path.join(PROJ, rel)
  switch (kind) {
    case 'claude-read':
      return { session_id: session, hook_event_name: 'PostToolUse', cwd: PROJ, tool_name: 'Read', tool_input: { file_path: file }, tool_response: numbered(SRC) }
    case 'claude-cat':
      return { session_id: session, hook_event_name: 'PostToolUse', cwd: PROJ, tool_name: 'Bash', tool_input: { command: `cat ${rel}` }, tool_response: { stdout: SRC, stderr: '', interrupted: false, isImage: false } }
    case 'copilot-view':
      return { session_id: session, cwd: PROJ, tool_name: 'view', tool_input: { path: file }, tool_response: SRC }
    case 'copilot-cat':
      return { session_id: session, cwd: PROJ, tool_name: 'bash', tool_input: { command: `cat ${rel}` }, tool_response: SRC }
  }
}

function runEntry(entry: Exclude<Entry, 'hook server'>, kind: Kind, payload: Record<string, unknown>): string {
  const input = JSON.stringify(payload)
  const extra = kind.startsWith('copilot') ? { TOKEN_GOAT_HARNESS_OVERRIDE: 'copilot_cli' } : undefined
  const env = tgIsolatedEnv(path.join(TMP, 'home'), extra)
  const argv = entry === 'token-goat hook' ? [BUNDLE, 'hook', 'post_tool_use'] : [RUNNER, HOOK_BUNDLE]
  const res = spawnSync(process.execPath, argv, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env })
  expect(res.status, res.stderr).toBe(0)
  return res.stdout
}

const EXPORT_LINES = (): string[] => SRC.split('\n').filter((l) => l.startsWith('export function'))

const KINDS: Kind[] = ['claude-read', 'claude-cat', 'copilot-view', 'copilot-cat']
const ENTRIES: Entry[] = ['token-goat hook', 'token-goat-hook.mjs', 'hook server']

describe('the built hook folds a whole-file source read from a cold start', () => {
  for (const entry of ENTRIES) {
    for (const kind of KINDS) {
      // tests/bash_structural_fold.test.ts already runs this way in.
      if (entry === 'token-goat hook' && kind === 'claude-cat') continue
      it(`${entry}: ${kind} keeps the skeleton`, async () => {
        const rel = freshCopy()
        const payload = payloadFor(kind, rel, `bundle-fold-${entry.length}-${kind}`)
        if (entry === 'hook server') {
          const sb = sandbox()
          startServer(sb, 0)
          await waitForSlots(sb, [0])
          // The server runs a call from the directory its client was started in, and a relative `cat` path that resolves under the system temp directory is a scratch file the shell fold declines (classifyCatPath). The sandbox's own project directory sits under it, so the client starts from the repository, as the in-process rows' spawn does by inheritance.
          const out = relay(sb, 'post_tool_use', JSON.stringify(payload), { cwd: ROOT, env: kind.startsWith('copilot') ? { TOKEN_GOAT_HARNESS_OVERRIDE: 'copilot_cli' } : {} }) ?? ''
          expectFolded(out)
        } else {
          expectFolded(runEntry(entry, kind, payload))
        }
      })
    }
  }
})

function expectFolded(stdout: string): void {
  expect(stdout).toContain(PARTIAL_VIEW)
  for (const line of EXPORT_LINES()) expect(stdout).toContain(JSON.stringify(line).slice(1, -1))
}
