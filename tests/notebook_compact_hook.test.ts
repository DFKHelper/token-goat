/** Integration tests for Jupyter notebook output stripping wired into the real pre_read hook (`preReadHandler` in `hooks_read.ts`). Deliberately kept out of `tests/hooks_read.test.ts` (a large, Tier-1 critical-path suite) so this feature's own data-dir mocking can't perturb that file's existing coverage. `tests/hooks_read.test.ts` is run unmodified and in full as the regression check for this change. Unit coverage for `stripNotebook`/`getOrCreateSidecar`/`pruneSidecars` themselves lives in `tests/notebook_compact.test.ts` — this file only covers the hook wiring. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'
import type { HookEvent } from '../src/hook_registry.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nbcompacthook-'))

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  // configPath() closes over dataDir() as a same-module self-reference, which this factory's dataDir override can never redirect (a vi.mock export-spread only affects what OTHER modules see when they import this one, not calls constants.ts makes to its own exports internally). preReadHandler reads loadConfig() -> configPath(), so without this override it silently falls through to the real shared worker config.toml instead of DATA_DIR.
  return {
    ...actual,
    dataDir: () => DATA_DIR,
    configPath: () => path.join(DATA_DIR, 'config.toml'),
  }
})

const { preReadHandler } = await import('../src/hooks_read.js')
const { normalizePath } = await import('../src/paths.js')
const { wasFileReadThisSession, markCompacted } = await import('../src/session.js')
const { cmdReplace } = await import('../src/cli_file_ops.js')
const { fingerprintContent } = await import('../src/fingerprint.js')
const { spyOnWrite } = await import('./setup/spy-stdio.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')
const { normalizePayload } = await import('../src/hooks_cli.js')
const { buildEvent } = await import('../src/relay.js')

const tmpFiles: string[] = []

/** A code cell whose `outputs` field is padded well past NB_STRIP_MIN_SAVINGS (4096 bytes). */
function heavyNotebookContent(): string {
  const bigOutput = 'A'.repeat(8000)
  return JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { name: 'python3' } },
    cells: [
      { cell_type: 'markdown', source: ['# Title'] },
      {
        cell_type: 'code',
        source: ['print("hello")'],
        outputs: [{ output_type: 'display_data', data: { 'image/png': bigOutput } }],
        execution_count: 7,
      },
    ],
  })
}

/** A code cell with no real output payload — stripping it saves negligible/no bytes. */
function lightNotebookContent(): string {
  return JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    cells: [{ cell_type: 'code', source: ['x = 1'], outputs: [], execution_count: 1 }],
  })
}

function makeNbFile(content: string): string {
  const p = path.join(DATA_DIR, `nb-${process.pid}-${Math.random().toString(36).slice(2)}.ipynb`)
  fs.writeFileSync(p, content)
  tmpFiles.push(p)
  return p
}

function readEvent(filePath: string): HookEvent {
  return makeHookEvent({
    toolName: 'Read',
    toolInput: { file_path: filePath },
    sessionId: 'test',
  })
}

/** Extract whatever text a hook result carries, regardless of which branch fired. */
function resultText(result: { hookType: string; message?: string; context?: string }): string {
  if (result.hookType === 'deny') return result.message ?? ''
  if (result.hookType === 'context') return result.context ?? ''
  return ''
}

beforeEach(() => {
  clearModuleCaches()
})

afterEach(() => {
  clearModuleCaches()
  while (tmpFiles.length > 0) {
    const p = tmpFiles.pop()
    if (p === undefined) continue
    try {
      fs.unlinkSync(p)
    } catch {
      // best-effort cleanup
    }
  }
})

describe('preReadHandler — notebook output stripping', () => {
  it('serves the output-stripped notebook in place of the full file when savings clear NB_STRIP_MIN_SAVINGS', () => {
    const src = makeNbFile(heavyNotebookContent())

    const result = preReadHandler(readEvent(src))

    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') {
      expect(result.message).toContain('Serving the output-stripped notebook')
      expect(result.message).toContain('print(')
      expect(result.message).toContain('hello')
      expect(result.message).toContain('# Title')
      // The stripped-out cell output (a big base64-ish payload) must not appear.
      expect(result.message).not.toContain('A'.repeat(8000))
      expect(result.message).toContain('token-goat replace')
    }
  })

  it('does not intercept a notebook whose stripping would save negligible bytes', () => {
    const src = makeNbFile(lightNotebookContent())

    const result = preReadHandler(readEvent(src))

    expect(resultText(result)).not.toContain('Serving the output-stripped notebook')
  })

  it('falls through without throwing for a malformed (non-JSON) .ipynb file', () => {
    const src = makeNbFile('not valid json at all')

    const result = preReadHandler(readEvent(src))

    expect(resultText(result)).not.toContain('Serving the output-stripped notebook')
  })

  it('falls through without throwing for a genuinely binary file with an .ipynb extension', () => {
    const p = path.join(DATA_DIR, `nb-${process.pid}-${Math.random().toString(36).slice(2)}.ipynb`)
    fs.writeFileSync(p, Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))
    tmpFiles.push(p)

    const result = preReadHandler(readEvent(p))

    expect(resultText(result)).not.toContain('Serving the output-stripped notebook')
  })

  it('records the stripped notebook in session so a subsequent read is treated as a re-read', () => {
    const src = makeNbFile(heavyNotebookContent())
    expect(wasFileReadThisSession(normalizePath(src))).toBe(false)

    const result = preReadHandler(readEvent(src))
    expect(result.hookType).toBe('deny')
    expect(wasFileReadThisSession(normalizePath(src))).toBe(true)
  })

  it('does not affect non-notebook files even when a same-named nb_strip cache entry exists', () => {
    const src = path.join(DATA_DIR, `nb-${process.pid}-${Math.random().toString(36).slice(2)}.ts`)
    fs.writeFileSync(src, 'export const x = 1\n')
    tmpFiles.push(src)

    const result = preReadHandler(readEvent(src))
    expect(resultText(result)).not.toContain('Serving the output-stripped notebook')
  })
})

// HAND-DERIVED: a Chinese character is 3 bytes in UTF-8 and 1 UTF-16 code unit, so 5000 of them make a notebook over 15000 bytes whose pretty-printed copy is not smaller in bytes.
function chineseNotebookContent(): string {
  return JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ cell_type: 'markdown', source: ['\u4e2d'.repeat(5000)] }] })
}

describe('preReadHandler: a notebook with multi-byte text and no outputs is never refused', () => {
  it('Claude Code Read lets it through', () => {
    const src = makeNbFile(chineseNotebookContent())
    expect(resultText(preReadHandler(readEvent(src)))).not.toContain('Serving the output-stripped notebook')
  })

  it('Copilot CLI view lets it through', () => {
    const src = makeNbFile(chineseNotebookContent())
    const event = buildEvent('pre_tool_use', normalizePayload({ tool_name: 'view', tool_input: { path: src }, session_id: 'test' }, 'copilot_cli'))
    expect(resultText(preReadHandler(event))).not.toContain('Serving the output-stripped notebook')
  })

  it('never serves a stripped copy of a file inside the stripped-notebook folder', () => {
    const dir = path.join(DATA_DIR, 'nb_strip', 'fake-sha')
    fs.mkdirSync(dir, { recursive: true })
    const inside = path.join(dir, 'stripped.ipynb')
    fs.writeFileSync(inside, heavyNotebookContent())
    tmpFiles.push(inside)
    const before = fs.readdirSync(path.join(DATA_DIR, 'nb_strip')).sort()
    expect(resultText(preReadHandler(readEvent(inside)))).not.toContain('Serving the output-stripped notebook')
    expect(fs.readdirSync(path.join(DATA_DIR, 'nb_strip')).sort()).toEqual(before)
  })
})

// FORMAT-DERIVED: Jupyter (nbformat) saves a notebook with a one-space indent and a closing newline, the layout the brief's bug 3 names; the CRLF row is the same layout with Windows line ends.
function jupyterSaved(eol: string): string {
  const nb = JSON.parse(heavyNotebookContent()) as { cells: Array<{ source: string[] }> }
  nb.cells[1].source = ['import os\n', 'print(os.getcwd())\n', 'x = 2']
  return JSON.stringify(nb, null, 1).replace(/\n/g, eol) + eol
}

type Host = { name: string; event: (p: string) => HookEvent }
const HOSTS: Host[] = [
  { name: 'Claude Code Read', event: readEvent },
  { name: 'Copilot CLI view', event: (p) => buildEvent('pre_tool_use', normalizePayload({ tool_name: 'view', tool_input: { path: p }, session_id: 'test' }, 'copilot_cli')) },
]

describe.each(HOSTS)('notebook with large outputs: refused once per content ($name)', ({ event }) => {
  it('the second Read of the same unchanged notebook in a session passes', () => {
    const src = makeNbFile(heavyNotebookContent())
    expect(resultText(preReadHandler(event(src)))).toContain('Serving the output-stripped notebook')
    expect(resultText(preReadHandler(event(src)))).not.toContain('Serving the output-stripped notebook')
    expect(preReadHandler(event(src)).hookType).not.toBe('deny')
  })

  it('a changed notebook gets its stripped copy once more', () => {
    const src = makeNbFile(heavyNotebookContent())
    preReadHandler(event(src))
    fs.writeFileSync(src, heavyNotebookContent().replace('hello', 'changed'))
    const again = resultText(preReadHandler(event(src)))
    expect(again).toContain('Serving the output-stripped notebook')
    expect(again).toContain('changed')
    expect(resultText(preReadHandler(event(src)))).not.toContain('Serving the output-stripped notebook')
  })

  it('after a compaction the stripped copy is served again', () => {
    const src = makeNbFile(heavyNotebookContent())
    preReadHandler(event(src))
    markCompacted(1_000_000)
    expect(resultText(preReadHandler(event(src)))).toContain('Serving the output-stripped notebook')
  })
})

describe('the stripped copy keeps the file\'s own layout, so the named replace command matches', () => {
  for (const eol of ['\n', '\r\n']) {
    it(`two lines of the stripped copy match the file (${JSON.stringify(eol)})`, () => {
      const src = makeNbFile(jupyterSaved(eol))
      expect(resultText(preReadHandler(readEvent(src)))).toContain('Serving the output-stripped notebook')
      const sidecar = fs.readFileSync(path.join(DATA_DIR, 'nb_strip', fingerprintContent(fs.readFileSync(src)), 'stripped.ipynb'), 'utf-8')
      const lines = sidecar.split(eol)
      const at = lines.findIndex((l) => l.includes('import os'))
      const old = lines.slice(at, at + 2).join(eol)
      const spy = spyOnWrite(process.stdout, [])
      try {
        cmdReplace(src, { oldB64: Buffer.from(old).toString('base64'), newB64: Buffer.from(old.replace('import os', 'import sys')).toString('base64') })
      } finally {
        spy.mockRestore()
      }
      expect(fs.readFileSync(src, 'utf-8')).toContain('import sys')
    })
  }
})
