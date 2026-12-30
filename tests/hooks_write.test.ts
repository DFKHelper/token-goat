import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'
import type { HookEvent } from '../src/hook_registry.js'
import type { HookOutput } from '../src/types.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-write-'))
const TEST_CONFIG_PATH = path.join(DATA_DIR, 'config.toml')

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  return { ...actual, dataDir: () => DATA_DIR, configPath: () => TEST_CONFIG_PATH }
})

// vi.mock is hoisted -- spy on recordStat while still calling through, mirroring tests/hooks_glob.test.ts's pattern.
vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  const real = original['recordStat'] as (...args: unknown[]) => void
  return { ...original, recordStat: vi.fn((...args: unknown[]) => real(...args)) }
})

const { preWriteRewriteHandler } = await import('../src/hooks_write.js')
const { recordStat } = await import('../src/stats.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { defaultConfig, invalidateConfigCache, saveConfig } = await import('../src/config.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')
const { normalizePayload } = await import('../src/hooks_cli.js')
const { normalizePath } = await import('../src/paths.js')
const { siblingCandidates } = await import('../src/sibling_copy.js')
const { findNewElisionLine } = await import('../src/write_guards.js')
const { runBundle, tgIsolatedEnv } = await import('./helpers/bundle.js')
const { recordReadShape } = await import('../src/read_shape.js')
const { recordFileRead, recordFileLineRange, markCompacted } = await import('../src/session.js')
const { postEditHandler } = await import('../src/hooks_edit.js')
const { postReadHandler } = await import('../src/hooks_read_post.js')
const { postBashHandler } = await import('../src/hooks_bash_post.js')

const FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-write-files-'))

function writeEvent(filePath: string | undefined, content: unknown): HookEvent {
  return makeHookEvent({
    eventName: 'pre_tool_use',
    toolName: 'Write',
    toolInput: filePath === undefined ? { content } : { file_path: filePath, content },
    sessionId: 'test',
  })
}

/** Build a synthetic N-line file body, one distinct line per index so line-level identity is unambiguous for the LCS comparison. */
function makeLines(n: number, prefix = 'line'): string {
  const lines: string[] = []
  for (let i = 0; i < n; i++) lines.push(`${prefix} ${i}`)
  return lines.join('\n') + '\n'
}

beforeEach(() => {
  clearModuleCaches()
  vi.mocked(recordStat).mockClear()
  try { fs.unlinkSync(TEST_CONFIG_PATH) } catch { /* ok */ }
  invalidateConfigCache()
})

afterEach(() => {
  clearModuleCaches()
  try { fs.unlinkSync(TEST_CONFIG_PATH) } catch { /* ok */ }
  invalidateConfigCache()
})

// Synthetic line-diff bodies use .txt so the syntax preflight tests remain separate from rewrite-hint coverage.
describe('preWriteRewriteHandler', () => {
  it('ignores non-Write events', async () => {
    const event = makeHookEvent({ toolName: 'Edit', toolInput: {} })
    expect((await preWriteRewriteHandler(event)).hookType).toBe('pass')
  })

  it('passes through a Write to a brand-new file with zero comparison attempted', async () => {
    const target = path.join(FILES_DIR, 'brand-new.txt')
    expect(fs.existsSync(target)).toBe(false)
    const result = await preWriteRewriteHandler(writeEvent(target, makeLines(100)))
    expect(result.hookType).toBe('pass')
    expect(vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'write_rewrite_hint')).toBeUndefined()
  })

  it('passes through when the file exists but is small (below write_rewrite_min_lines)', async () => {
    const target = path.join(FILES_DIR, 'small.txt')
    fs.writeFileSync(target, makeLines(10))
    // New content keeps only 1 of the 10 old lines -- would clearly fire on a large file, but this file is trivially small (default floor is 40 lines), so it must pass regardless.
    const newContent = 'line 0\n' + makeLines(9, 'brand-new-line').replace(/\n$/, '')
    const result = await preWriteRewriteHandler(writeEvent(target, newContent))
    expect(result.hookType).toBe('pass')
  })

  it('fires the hint for a large file where most lines are unchanged', async () => {
    const target = path.join(FILES_DIR, 'mostly-unchanged.txt')
    const oldLines: string[] = []
    for (let i = 0; i < 100; i++) oldLines.push(`line ${i}`)
    fs.writeFileSync(target, oldLines.join('\n') + '\n')

    // Change only 2 of the 100 lines -- 98% unchanged, well above the default 75% floor.
    const newLines = [...oldLines]
    newLines[10] = 'CHANGED line 10'
    newLines[50] = 'CHANGED line 50'
    const result = await preWriteRewriteHandler(writeEvent(target, newLines.join('\n') + '\n'))

    expect(result.hookType).toBe('context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('Edit')
    }
    expect(vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'write_rewrite_hint')).toBeDefined()
  })

  it('does not fire (false positive) for a large file that is a genuine, mostly-different rewrite', async () => {
    const target = path.join(FILES_DIR, 'genuine-rewrite.txt')
    fs.writeFileSync(target, makeLines(100, 'old'))

    // Entirely different line content -- a real rewrite, not a small edit.
    const result = await preWriteRewriteHandler(writeEvent(target, makeLines(100, 'totally-different-content')))

    expect(result.hookType).toBe('pass')
    expect(vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'write_rewrite_hint')).toBeUndefined()
  })

  it('passes through identical content (no-op write)', async () => {
    const target = path.join(FILES_DIR, 'identical.txt')
    const body = makeLines(100)
    fs.writeFileSync(target, body)
    const result = await preWriteRewriteHandler(writeEvent(target, body))
    expect(result.hookType).toBe('pass')
  })

  it('fails open when content is missing or non-string', async () => {
    const target = path.join(FILES_DIR, 'no-content.ts')
    fs.writeFileSync(target, makeLines(100))
    expect((await preWriteRewriteHandler(writeEvent(target, undefined))).hookType).toBe('pass')
    expect((await preWriteRewriteHandler(writeEvent(target, 12345))).hookType).toBe('pass')
  })

  it('fails open when file_path is missing', async () => {
    expect((await preWriteRewriteHandler(writeEvent(undefined, makeLines(100)))).hookType).toBe('pass')
  })

  it('fails open when the path is a directory, not a file', async () => {
    const dirTarget = fs.mkdtempSync(path.join(FILES_DIR, 'a-dir-'))
    const result = await preWriteRewriteHandler(writeEvent(dirTarget, makeLines(100)))
    expect(result.hookType).toBe('pass')
  })

  it('fails open when the file cannot be read (permission-style error simulated via ENOENT after stat)', async () => {
    // A path that statSync itself cannot resolve (nonexistent parent dir with trailing slash weirdness is fragile across platforms) -- instead assert the already-covered brand-new-file path and a bogus null-byte path both degrade to pass rather than throwing.
    const bogus = path.join(FILES_DIR, 'does\x00not-exist.ts')
    await expect(preWriteRewriteHandler(writeEvent(bogus, makeLines(100)))).resolves.toBeDefined()
    expect((await preWriteRewriteHandler(writeEvent(bogus, makeLines(100)))).hookType).toBe('pass')
  })

  it('fails open without reading the old file when it exceeds the byte-size cap, even though its line count is well under MAX_LINES_FOR_DIFF', async () => {
    const target = path.join(FILES_DIR, 'huge-few-lines.txt')
    // 200 lines of 30KB each (~6MB total) -- far over the 4MB byte cap, but only 200 lines, well under MAX_LINES_FOR_DIFF (4000). Pre-fix, the only gate was the line-count check performed AFTER the full file was already read and split, so this shape sailed straight through: full readFileSync of ~6MB, followed by a hint firing since 200 < 4000 and most lines are unchanged.
    const oldLines: string[] = []
    for (let i = 0; i < 200; i++) oldLines.push(`line ${i} ` + 'x'.repeat(30_000))
    fs.writeFileSync(target, oldLines.join('\n') + '\n')

    const newLines = [...oldLines]
    newLines[10] = 'CHANGED line 10'
    const result = await preWriteRewriteHandler(writeEvent(target, newLines.join('\n') + '\n'))

    expect(result.hookType).toBe('pass')
    expect(vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'write_rewrite_hint')).toBeUndefined()
  })

  // Mutation guard: a lowered write_rewrite_min_lines / write_rewrite_unchanged_pct must actually change behavior, proving the fields drive this gate rather than a hardcoded literal.
  it('write_rewrite_min_lines wiring: a file too small at the default floor fires once the floor is lowered', async () => {
    const target = path.join(FILES_DIR, 'wiring-min-lines.txt')
    const oldLines: string[] = []
    for (let i = 0; i < 20; i++) oldLines.push(`line ${i}`)
    fs.writeFileSync(target, oldLines.join('\n') + '\n')

    const newLines = [...oldLines]
    newLines[5] = 'CHANGED'
    const content = newLines.join('\n') + '\n'

    // 20 lines is below the default floor (40) -- passes.
    expect((await preWriteRewriteHandler(writeEvent(target, content))).hookType).toBe('pass')

    const cfg = defaultConfig()
    cfg.hints.write_rewrite_min_lines = 10
    saveConfig(cfg)
    invalidateConfigCache()

    // Same file, same content -- now clears the lowered floor and fires.
    expect((await preWriteRewriteHandler(writeEvent(target, content))).hookType).toBe('context')
  })

  it('reports the file\'s real line count and unchanged percentage, not the ones a trailing newline inflates (regression: split on a final newline yields a phantom empty element, so a 40-line file was described as 41-line and 30 of 40 kept lines as 76%)', async () => {
    const target = path.join(FILES_DIR, 'trailing-newline.txt')
    const oldLines: string[] = []
    for (let i = 0; i < 40; i++) oldLines.push(`line ${i}`)
    fs.writeFileSync(target, oldLines.join('\n') + '\n')

    const newLines = [...oldLines]
    for (let i = 30; i < 40; i++) newLines[i] = `CHANGED ${i}`
    const result = await preWriteRewriteHandler(writeEvent(target, newLines.join('\n') + '\n'))

    expect(result.hookType).toBe('context')
    if (result.hookType !== 'context') return
    expect(result.context).toContain('40-line file')
    expect(result.context).not.toContain('41-line file')
    // 30 of 40 lines kept is exactly 75%, not the 76% the phantom element's free match produced.
    expect(result.context).toContain('75% of its lines are unchanged')
  })

  it('counts a file one line short of write_rewrite_min_lines as short (regression: the phantom trailing element let a 39-line file clear a 40-line floor)', async () => {
    const target = path.join(FILES_DIR, 'floor-off-by-one.txt')
    const oldLines: string[] = []
    for (let i = 0; i < 39; i++) oldLines.push(`line ${i}`)
    fs.writeFileSync(target, oldLines.join('\n') + '\n')

    const newLines = [...oldLines]
    newLines[0] = 'CHANGED 0'

    const cfg = defaultConfig()
    cfg.hints.write_rewrite_min_lines = 40
    saveConfig(cfg)
    invalidateConfigCache()

    expect((await preWriteRewriteHandler(writeEvent(target, newLines.join('\n') + '\n'))).hookType).toBe('pass')
  })

  it('write_rewrite_unchanged_pct wiring: raising the threshold suppresses a hint that fired at the default', async () => {
    const target = path.join(FILES_DIR, 'wiring-pct.txt')
    const oldLines: string[] = []
    for (let i = 0; i < 100; i++) oldLines.push(`line ${i}`)
    fs.writeFileSync(target, oldLines.join('\n') + '\n')

    // 80% unchanged: 20 of 100 lines change.
    const newLines = [...oldLines]
    for (let i = 0; i < 20; i++) newLines[i] = `CHANGED ${i}`
    const content = newLines.join('\n') + '\n'

    // Default floor is 75% -- 80% clears it and fires.
    expect((await preWriteRewriteHandler(writeEvent(target, content))).hookType).toBe('context')

    const cfg = defaultConfig()
    cfg.hints.write_rewrite_unchanged_pct = 90
    saveConfig(cfg)
    invalidateConfigCache()

    // Same 80%-unchanged content no longer clears the raised 90% floor -- passes.
    expect((await preWriteRewriteHandler(writeEvent(target, content))).hookType).toBe('pass')
  })
})

// The partial-view guard (hints.write_blind_drop). Payload shapes: Claude Code Write/Edit/MultiEdit tool_input is FORMAT-DERIVED from https://code.claude.com/docs/en/hooks (file_path + content; file_path + old_string + new_string; file_path + edits[]). Copilot CLI `create` {path, file_text} is CAPTURE: the arguments of a real `create` tool call in a Copilot CLI 1.0.x session log (events.jsonl, toolName "create"), run through the real normalizePayload. Codex `apply_patch` {command: <V4A patch>} is FORMAT-DERIVED from codex-rs core/src/tools/handlers/apply_patch.rs (see the comment in hooks_cli.ts::normalizePayload) with the tool name CAPTURE, codex-cli 0.155.0 (tests/install_codex.test.ts). Marker strings and line counts are HAND-DERIVED. That Codex can deny an apply_patch from its pre-tool hook is FORMAT-DERIVED from openai/codex at a9b0815, read off main: codex-rs/core/src/tools/registry.rs lines 701-722 (the hook outcome that blocks a call) and codex-rs/core/src/tools/handlers/apply_patch.rs line 395.
describe('write_blind_drop guard', () => {
  const PLACEHOLDER = '// ... rest of file unchanged ...'

  function editEvent(toolName: string, toolInput: Record<string, unknown>): HookEvent {
    return makeHookEvent({ eventName: 'pre_tool_use', toolName, toolInput, sessionId: 'test' })
  }

  function setPolicy(policy: 'deny' | 'warn' | 'off', quietHours = ''): void {
    const cfg = defaultConfig()
    cfg.hints.write_blind_drop = policy
    cfg.hints.quiet_hours = quietHours
    saveConfig(cfg)
    invalidateConfigCache()
  }

  /** A 100-line file on disk whose last Read the session records as `shape`, with `served` as the windows it was shown. */
  function seedPartialRead(name: string, shape: 'partial' | 'outline' | 'fold', served: Array<[number, number]>): { target: string; lines: string[] } {
    const target = path.join(FILES_DIR, name)
    const lines = makeLines(100).trimEnd().split('\n')
    fs.writeFileSync(target, lines.join('\n') + '\n')
    recordFileRead(target, false)
    for (const [s, e] of served) recordFileLineRange(target, s, e)
    recordReadShape('test', normalizePath(target), shape)
    return { target, lines }
  }

  describe('placeholder lines', () => {
    it('denies a Write whose new content carries a placeholder the file does not hold, naming the line', async () => {
      const target = path.join(FILES_DIR, 'ph-existing.txt')
      fs.writeFileSync(target, makeLines(50))
      const result = await preWriteRewriteHandler(writeEvent(target, 'line 0\n' + PLACEHOLDER + '\n'))
      expect(result.hookType).toBe('deny')
      if (result.hookType === 'deny') expect(result.message).toContain(PLACEHOLDER)
      expect(vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'write_blind_drop')?.[4]).toContain('kind=placeholder')
    })

    it('lets the identical call through on the retry', async () => {
      const target = path.join(FILES_DIR, 'ph-retry.txt')
      fs.writeFileSync(target, makeLines(50))
      const event = writeEvent(target, 'line 0\n' + PLACEHOLDER + '\n')
      expect((await preWriteRewriteHandler(event)).hookType).toBe('deny')
      expect((await preWriteRewriteHandler(event)).hookType).toBe('pass')
    })

    it('passes a placeholder line the file already holds', async () => {
      const target = path.join(FILES_DIR, 'ph-already.txt')
      fs.writeFileSync(target, 'line 0\n' + PLACEHOLDER + '\nline 2\n')
      expect((await preWriteRewriteHandler(writeEvent(target, 'line 0\n' + PLACEHOLDER + '\nline 2 changed\n'))).hookType).toBe('pass')
    })

    it('flags a brand-new file that is a placeholder, and passes one that is not', async () => {
      const target = path.join(FILES_DIR, 'ph-new.txt')
      expect((await preWriteRewriteHandler(writeEvent(target, 'import x from "x"\n// ... existing code ...\n'))).hookType).toBe('deny')
      expect((await preWriteRewriteHandler(writeEvent(path.join(FILES_DIR, 'ph-new-clean.txt'), 'import x from "x"\n'))).hookType).toBe('pass')
    })

    // HAND-DERIVED from the review of the first version: each line is ordinary code or prose that an earlier pattern took for a placeholder (a spread or rest binding written across lines, a comment that only starts like a marker, and markdown or SQL headings and bullets that share a comment lead).
    it.each([
      '// existing code path handles retries',
      '// the rest of the file is generated, do not hand-edit',
      '# unchanged since v1 because the schema froze',
      'const rest = [...remaining]',
      '// ... spread the options here',
      '...existing,',
      '...remaining',
      '  ...unchanged,',
      '// ... existing users are migrated lazily',
      '# ... remaining args are forwarded',
      '## Existing code',
      '# Remaining content',
      '* existing code',
      '* ...rest of the list',
      '"""existing code"""',
      '-- remaining content',
    ])('does not mistake ordinary prose or code for a placeholder: %s', async (line) => {
      const target = path.join(FILES_DIR, 'ph-prose-' + Buffer.from(line).toString('hex').slice(0, 40) + '.txt')
      expect((await preWriteRewriteHandler(writeEvent(target, line + '\n'))).hookType).toBe('pass')
    })

    it.each([
      '// ... existing code ...',
      '# ... rest unchanged',
      '/* rest of the file unchanged */',
      '<!-- ... remaining content ... -->',
      '[truncated]',
      '[... remaining content omitted ...]',
      '* ... existing code ...',
      '... rest of methods ...',
      '... remaining handlers ...',
      '// ... remaining content ...',
      '... 29 more lines of recordEditedFile (46-74) folded -- token-goat read "x::y@38"',
    ])('recognizes the placeholder %s', async (line) => {
      const target = path.join(FILES_DIR, 'ph-kind-' + Math.abs(line.length * 17 + line.charCodeAt(4)) + '.txt')
      expect((await preWriteRewriteHandler(writeEvent(target, line + '\n'))).hookType).toBe('deny')
    })

    it('checks an Edit new_string, passing when old_string already holds the marker', async () => {
      const target = path.join(FILES_DIR, 'ph-edit.txt')
      fs.writeFileSync(target, 'a\nb\n')
      expect((await preWriteRewriteHandler(editEvent('Edit', { file_path: target, old_string: 'b', new_string: '// ... existing code ...' }))).hookType).toBe('deny')
      const held = path.join(FILES_DIR, 'ph-edit-held.txt')
      fs.writeFileSync(held, 'a\n// ... existing code ...\n')
      expect((await preWriteRewriteHandler(editEvent('Edit', { file_path: held, old_string: '// ... existing code ...', new_string: '// ... existing code ...\nc' }))).hookType).toBe('pass')
    })

    it('checks every edit of a MultiEdit', async () => {
      const target = path.join(FILES_DIR, 'ph-multi.txt')
      fs.writeFileSync(target, 'a\nb\n')
      const edits = [{ old_string: 'a', new_string: 'A' }, { old_string: 'b', new_string: '// rest of file unchanged' }]
      expect((await preWriteRewriteHandler(editEvent('MultiEdit', { file_path: target, edits }))).hookType).toBe('deny')
    })

    it('reads a Copilot CLI create through the real payload normalization', async () => {
      const target = path.join(FILES_DIR, 'ph-copilot.txt')
      fs.writeFileSync(target, makeLines(50))
      const wire = { tool_name: 'create', tool_input: { path: target, file_text: 'line 0\n' + PLACEHOLDER + '\n' } }
      const normalized = normalizePayload(wire, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
      expect(normalized.tool_name).toBe('Write')
      expect((await preWriteRewriteHandler(editEvent(normalized.tool_name, normalized.tool_input))).hookType).toBe('deny')
    })

    it('reads a Copilot CLI edit through the real payload normalization', async () => {
      const target = path.join(FILES_DIR, 'ph-copilot-edit.txt')
      fs.writeFileSync(target, 'a\nb\n')
      // PROVENANCE: FORMAT-DERIVED, not a capture of an executed call: the system.message in a real Copilot CLI 1.0.88 session log (<user>/.copilot/session-state/<session>/events.jsonl) documents the edit tool with the arguments path, old_str and new_str. No executed edit call was present in the available logs, so this proves agreement with the producer's description and not that a shipped build sends it. Marker text is HAND-DERIVED.
      const wire = { tool_name: 'edit', tool_input: { path: target, old_str: 'b', new_str: '// ... existing code ...' } }
      const normalized = normalizePayload(wire, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
      expect((await preWriteRewriteHandler(editEvent(normalized.tool_name, normalized.tool_input))).hookType).toBe('deny')
    })

    // PROVENANCE: FORMAT-DERIVED: Claude Code Edit is {file_path, old_string, new_string} (code.claude.com/docs/en/hooks); Copilot CLI edit is {path, old_str, new_str} as in the row above. The target lies in a temp folder that is no git repository, so git gives no answer.
    it.each(['claude', 'copilot'])('lets an edit of a file holding a mock declaration pass from %s, and refuses an added one', async (host) => {
      const held = 'const mockServer = createServer()'
      const target = path.join(FILES_DIR, `mock-held-${host}.ts`)
      fs.writeFileSync(target, `${held}\nconst port = 1\n`)
      const send = async (oldText: string, newText: string): Promise<HookOutput> => {
        if (host === 'claude') return preWriteRewriteHandler(editEvent('Edit', { file_path: target, old_string: oldText, new_string: newText }))
        const normalized = normalizePayload({ tool_name: 'edit', tool_input: { path: target, old_str: oldText, new_str: newText } }, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
        return preWriteRewriteHandler(editEvent(normalized.tool_name, normalized.tool_input))
      }
      expect((await send('const port = 1', 'const port = 2')).hookType).toBe('pass')
      const added = await send('const port = 1', `const port = 1\n${held}`)
      expect(added.hookType).toBe('deny')
      if (added.hookType === 'deny') expect(added.message).toContain('mock-data-leak')
      expect((await send('const port = 1', 'const mockClient = createClient()')).hookType).toBe('deny')
    })

    it('reads the added lines of a Codex apply_patch, and passes a patch that adds none', async () => {
      const target = path.join(FILES_DIR, 'ph-codex.txt')
      fs.writeFileSync(target, 'a\nb\n')
      const patch = (added: string): string => `*** Begin Patch\n*** Update File: ${target}\n@@\n-b\n+${added}\n*** End Patch\n`
      const wire = (command: string) => ({ tool_name: 'apply_patch', tool_input: { command } })
      const bad = normalizePayload(wire(patch('// ... existing code ...')), 'codex') as { tool_name: string; tool_input: Record<string, unknown> }
      expect(bad.tool_name).toBe('Edit')
      expect((await preWriteRewriteHandler(editEvent(bad.tool_name, bad.tool_input))).hookType).toBe('deny')
      const good = normalizePayload(wire(patch('c')), 'codex') as { tool_name: string; tool_input: Record<string, unknown> }
      expect((await preWriteRewriteHandler(editEvent(good.tool_name, good.tool_input))).hookType).toBe('pass')
    })
  })

  describe('whole-file Write after a partial read', () => {
    it('denies a Write that drops lines outside the windows the session was shown, naming them', async () => {
      const { target, lines } = seedPartialRead('bd-deny.txt', 'partial', [[1, 40]])
      const result = await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))
      expect(result.hookType).toBe('deny')
      if (result.hookType === 'deny') {
        expect(result.message).toContain('60 lines')
        expect(result.message).toContain('@41-100')
        expect(result.message).toContain('token-goat read')
      }
      expect(vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'write_blind_drop')?.[4]).toContain('kind=blind_drop last_read=partial')
    })

    it('lets the identical Write through on the retry', async () => {
      const { target, lines } = seedPartialRead('bd-retry.txt', 'partial', [[1, 40]])
      const event = writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n')
      expect((await preWriteRewriteHandler(event)).hookType).toBe('deny')
      expect((await preWriteRewriteHandler(event)).hookType).toBe('pass')
    })

    it('passes when the dropped lines were inside the served windows', async () => {
      const { target, lines } = seedPartialRead('bd-seen.txt', 'partial', [[1, 40], [41, 100]])
      expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('pass')
    })

    it('passes when the file was never read in part (no read shape)', async () => {
      const target = path.join(FILES_DIR, 'bd-noshape.txt')
      const lines = makeLines(100).trimEnd().split('\n')
      fs.writeFileSync(target, lines.join('\n') + '\n')
      expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('pass')
    })

    it('passes when the file was read whole after the partial read', async () => {
      const { target, lines } = seedPartialRead('bd-fullread.txt', 'partial', [[1, 40]])
      recordFileRead(target, true)
      expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('pass')
    })

    // HAND-DERIVED. The lines of a file this session wrote whole came from the model, so a ranged Read after that write must not make the next whole Write count them as unseen.
    describe('after a whole Write by this session', () => {
      const wroteWhole = async (name: string, agentId?: string): Promise<{ target: string; lines: string[] }> => {
        const target = path.join(FILES_DIR, name)
        const lines = makeLines(100).trimEnd().split('\n')
        fs.writeFileSync(target, lines.join('\n') + '\n')
        await postEditHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Write', toolInput: { file_path: target, content: 'x' }, sessionId: 'test', agentId }))
        return { target, lines }
      }
      const rangedRead = (target: string, key = 'test'): void => {
        recordFileRead(target, false)
        recordFileLineRange(target, 1, 40)
        recordReadShape(key, normalizePath(target), 'partial')
      }

      it('passes a second Write over the lines the session wrote, after a ranged Read', async () => {
        const { target, lines } = await wroteWhole('bd-own.txt')
        rangedRead(target)
        expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('pass')
      })

      it('still denies once something else changed the file', async () => {
        const { target, lines } = await wroteWhole('bd-own-outside.txt')
        fs.writeFileSync(target, lines.join('\n') + '\nan outside line\n')
        rangedRead(target)
        expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('deny')
      })

      it('still denies after a compaction', async () => {
        const { target, lines } = await wroteWhole('bd-own-compact.txt')
        markCompacted()
        rangedRead(target)
        expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('deny')
      })

      it('still denies another agent that never saw the file', async () => {
        const { target, lines } = await wroteWhole('bd-own-agent.txt')
        rangedRead(target, 'test:agent:sub')
        const event = makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Write', toolInput: { file_path: target, content: lines.slice(0, 40).join('\n') + '\nnew tail\n' }, sessionId: 'test', agentId: 'sub' })
        expect((await preWriteRewriteHandler(event)).hookType).toBe('deny')
      })
    })

    // HAND-DERIVED sequences; the Read envelope is CAPTURE-shaped as in tests/bash_cd_prefixed_cli_read_key.test.ts and the Copilot CLI argument keys {path, old_str, new_str, file_text} are those hooks_cli.ts documents. The guard counts the model's copy of a file as current only while the size and mtime stamp taken at its last whole Read or own Write still match.
    describe('our copy of the file is old', () => {
      const wholeRead = async (name: string): Promise<{ target: string; lines: string[] }> => {
        const target = path.join(FILES_DIR, name)
        const lines = makeLines(100).trimEnd().split('\n')
        fs.writeFileSync(target, lines.join('\n') + '\n')
        recordFileRead(target, true)
        const file = { filePath: target, content: lines.join('\n'), numLines: 100, startLine: 1, totalLines: 100 }
        await postReadHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: target }, sessionId: 'test', raw: { tool_response: { type: 'text', file } } }))
        return { target, lines }
      }
      const rangedRead = (target: string): void => {
        recordFileLineRange(target, 1, 40)
        recordReadShape('test', normalizePath(target), 'partial')
      }
      const anotherAgentChanges = (target: string, text: string): void => {
        const before = fs.statSync(target)
        fs.writeFileSync(target, text)
        const later = new Date(before.mtimeMs + 5000)
        fs.utimesSync(target, later, later)
      }
      const wholeWrite = (target: string, lines: string[]): HookEvent => writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n')
      const copilotEdit = (target: string): HookEvent => {
        const wire = { tool_name: 'edit', tool_input: { path: target, old_str: 'line 5\n', new_str: 'line 5 edited\n' } }
        const n = normalizePayload(wire, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
        return makeHookEvent({ eventName: 'pre_tool_use', toolName: n.tool_name, toolInput: n.tool_input, sessionId: 'test' })
      }
      const claudeEdit = (target: string): HookEvent => makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput: { file_path: target, old_string: 'line 5\n', new_string: 'line 5 edited\n' }, sessionId: 'test' })
      const ownEdit = async (pre: HookEvent, target: string): Promise<void> => {
        await preWriteRewriteHandler(pre)
        const text = fs.readFileSync(target, 'utf8').replace('line 5\n', 'line 5 edited\n')
        const before = fs.statSync(target)
        fs.writeFileSync(target, text)
        const later = new Date(before.mtimeMs + 5000)
        fs.utimesSync(target, later, later)
        await postEditHandler({ ...pre, eventName: 'post_tool_use' })
      }

      it('refuses a whole Write when another agent added lines after the whole Read', async () => {
        const { target, lines } = await wholeRead('stamp-added.txt')
        anotherAgentChanges(target, lines.join('\n') + '\n' + makeLines(6, 'theirs'))
        rangedRead(target)
        expect((await preWriteRewriteHandler(wholeWrite(target, lines))).hookType).toBe('deny')
      })

      it('still passes a whole Write when nothing changed since the whole Read', async () => {
        const { target, lines } = await wholeRead('stamp-same.txt')
        rangedRead(target)
        expect((await preWriteRewriteHandler(wholeWrite(target, lines))).hookType).toBe('pass')
      })

      it('counts a change to the same size as a change', async () => {
        const { target, lines } = await wholeRead('stamp-samesize.txt')
        anotherAgentChanges(target, lines.map((l) => l.toUpperCase()).join('\n') + '\n')
        rangedRead(target)
        expect((await preWriteRewriteHandler(wholeWrite(target, lines))).hookType).toBe('deny')
      })

      it('passes a whole Write after our own Edit moved the file on, Claude Code payload', async () => {
        const { target, lines } = await wroteWholeFile('stamp-edit-cc.txt')
        await ownEdit(claudeEdit(target), target)
        rangedRead(target)
        expect((await preWriteRewriteHandler(wholeWrite(target, lines))).hookType).toBe('pass')
      })

      it('passes a whole Write after our own Edit moved the file on, Copilot CLI payload', async () => {
        const { target, lines } = await wroteWholeFile('stamp-edit-cp.txt')
        await ownEdit(copilotEdit(target), target)
        rangedRead(target)
        expect((await preWriteRewriteHandler(wholeWrite(target, lines))).hookType).toBe('pass')
      })

      it('does not carry the stamp past an Edit when another agent had changed the file before it', async () => {
        const { target, lines } = await wroteWholeFile('stamp-edit-after-outside.txt')
        anotherAgentChanges(target, lines.join('\n') + '\n' + makeLines(6, 'theirs'))
        await ownEdit(claudeEdit(target), target)
        rangedRead(target)
        expect((await preWriteRewriteHandler(wholeWrite(target, lines))).hookType).toBe('deny')
      })

      it('keeps the present answer when the stamp is missing', async () => {
        const { target, lines } = seedPartialRead('stamp-none.txt', 'partial', [[1, 40]])
        expect((await preWriteRewriteHandler(wholeWrite(target, lines))).hookType).toBe('deny')
      })

      it.skipIf(process.platform !== 'win32')('finds the same stamp for a path spelled in another case', async () => {
        const { target, lines } = await wroteWholeFile('Stamp-Case.txt')
        const upper = path.join(path.dirname(target), 'STAMP-CASE.TXT')
        await ownEdit(claudeEdit(upper), target)
        rangedRead(target)
        expect((await preWriteRewriteHandler(wholeWrite(target, lines))).hookType).toBe('pass')
      })

      const wroteWholeFile = async (name: string): Promise<{ target: string; lines: string[] }> => {
        const target = path.join(FILES_DIR, name)
        const lines = makeLines(100).trimEnd().split('\n')
        fs.writeFileSync(target, lines.join('\n') + '\n')
        await postEditHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Write', toolInput: { file_path: target, content: 'x' }, sessionId: 'test' }))
        return { target, lines }
      }
    })

    it('passes when fewer than five unseen lines are dropped', async () => {
      const { target, lines } = seedPartialRead('bd-few.txt', 'partial', [[1, 96]])
      // Mostly-unchanged content may draw the unrelated rewrite hint; only the guard is under test.
      expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 96).join('\n') + '\nline 96\nline 97 changed\n'))).hookType).not.toBe('deny')
      expect(vi.mocked(recordStat).mock.calls.some((c) => c[0] === 'write_blind_drop')).toBe(false)
    })

    it('treats a partial shape with no recorded windows as unknown and passes', async () => {
      const { target, lines } = seedPartialRead('bd-nowindows.txt', 'partial', [])
      expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('pass')
    })

    it('denies after an outline-shaped read, which showed no lines at all', async () => {
      const { target, lines } = seedPartialRead('bd-outline.txt', 'outline', [])
      expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('deny')
    })

    it('passes after a fold-shaped read, whose shown lines cannot be placed', async () => {
      const { target, lines } = seedPartialRead('bd-fold.txt', 'fold', [])
      expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('pass')
    })
  })

  describe('the four write guards reached with each host payload shape', () => {
    // Claude Code sends Write as {file_path, content}; Copilot CLI sends create as {path, file_text} (FORMAT-DERIVED, the create rows above). Each row sends the same content through both shapes.
    const copilotCreate = (filePath: string | undefined, fileText: string): HookEvent => {
      const toolInput = filePath === undefined ? { file_text: fileText } : { path: filePath, file_text: fileText }
      const normalized = normalizePayload({ tool_name: 'create', tool_input: toolInput }, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
      return editEvent(normalized.tool_name, normalized.tool_input)
    }

    it('syntax: denies invalid JSON from both hosts, and passes a Copilot create that names no path', async () => {
      const claude = await preWriteRewriteHandler(writeEvent(path.join(FILES_DIR, 'shape-bad.json'), '{"value": }\n'))
      expect(claude.hookType).toBe('deny')
      if (claude.hookType === 'deny') expect(claude.message).toMatch(/line 1, column \d+.*token/)
      const copilot = await preWriteRewriteHandler(copilotCreate(path.join(FILES_DIR, 'shape-bad-cp.json'), '{"value": }\n'))
      expect(copilot.hookType).toBe('deny')
      if (copilot.hookType === 'deny') expect(copilot.message).toMatch(/line 1, column \d+.*token/)
      expect((await preWriteRewriteHandler(copilotCreate(undefined, '{"value": }\n'))).hookType).toBe('pass')
    })

    it('safety: denies a mock credential from both hosts', async () => {
      const content = 'const API_KEY = "mock-placeholder";\n'
      const claude = await preWriteRewriteHandler(writeEvent(path.join(FILES_DIR, 'shape-config.ts'), content))
      expect(claude.hookType).toBe('deny')
      if (claude.hookType === 'deny') expect(claude.message).toContain('mock-data-leak')
      const copilot = await preWriteRewriteHandler(copilotCreate(path.join(FILES_DIR, 'shape-config-cp.ts'), content))
      expect(copilot.hookType).toBe('deny')
      if (copilot.hookType === 'deny') expect(copilot.message).toContain('mock-data-leak')
    })

    it('elision: denies a placeholder line on an existing file from both hosts', async () => {
      // Two files, one per host: an identical retry on the same file is allowed through, so a shared file would let the second host pass.
      const content = 'line 0\n' + PLACEHOLDER + '\n'
      const claudeTarget = path.join(FILES_DIR, 'shape-elide-cc.txt')
      fs.writeFileSync(claudeTarget, makeLines(50))
      expect((await preWriteRewriteHandler(writeEvent(claudeTarget, content))).hookType).toBe('deny')
      const copilotTarget = path.join(FILES_DIR, 'shape-elide-cp.txt')
      fs.writeFileSync(copilotTarget, makeLines(50))
      expect((await preWriteRewriteHandler(copilotCreate(copilotTarget, content))).hookType).toBe('deny')
    })

    it('blind drop: denies a whole-file write from both hosts after a partial read', async () => {
      // Two seeds, one per host: an identical retry is allowed through, so a shared file would let the second host pass.
      const claudeSeed = seedPartialRead('shape-bd-cc.txt', 'partial', [[1, 40]])
      const claude = await preWriteRewriteHandler(writeEvent(claudeSeed.target, claudeSeed.lines.slice(0, 40).join('\n') + '\nnew tail\n'))
      expect(claude.hookType).toBe('deny')
      if (claude.hookType === 'deny') expect(claude.message).toContain('60 lines')
      const copilotSeed = seedPartialRead('shape-bd-cp.txt', 'partial', [[1, 40]])
      const copilot = await preWriteRewriteHandler(copilotCreate(copilotSeed.target, copilotSeed.lines.slice(0, 40).join('\n') + '\nnew tail\n'))
      expect(copilot.hookType).toBe('deny')
      if (copilot.hookType === 'deny') expect(copilot.message).toContain('60 lines')
    })
  })

  describe('hints.write_blind_drop', () => {
    it('warn adds a note instead of refusing, and quiet hours silence it', async () => {
      setPolicy('warn')
      const a = path.join(FILES_DIR, 'cfg-warn.txt')
      fs.writeFileSync(a, makeLines(10))
      expect((await preWriteRewriteHandler(writeEvent(a, PLACEHOLDER + '\n'))).hookType).toBe('context')
      setPolicy('warn', '00:00-23:59')
      const b = path.join(FILES_DIR, 'cfg-warn-quiet.txt')
      fs.writeFileSync(b, makeLines(10))
      expect((await preWriteRewriteHandler(writeEvent(b, PLACEHOLDER + '\n'))).hookType).toBe('pass')
    })

    it('deny stays in force inside quiet hours', async () => {
      setPolicy('deny', '00:00-23:59')
      const a = path.join(FILES_DIR, 'cfg-deny-quiet.txt')
      fs.writeFileSync(a, makeLines(10))
      expect((await preWriteRewriteHandler(writeEvent(a, PLACEHOLDER + '\n'))).hookType).toBe('deny')
    })

    it('off turns both checks off', async () => {
      setPolicy('off')
      const a = path.join(FILES_DIR, 'cfg-off.txt')
      fs.writeFileSync(a, makeLines(10))
      expect((await preWriteRewriteHandler(writeEvent(a, PLACEHOLDER + '\n'))).hookType).toBe('pass')
      const { target, lines } = seedPartialRead('cfg-off-bd.txt', 'partial', [[1, 40]])
      expect((await preWriteRewriteHandler(writeEvent(target, lines.slice(0, 40).join('\n') + '\nnew tail\n'))).hookType).toBe('pass')
    })
  })
})

// The sibling-copy advice (hints.write_sibling_copy). File names, line counts and the 75% / 40-line defaults are HAND-DERIVED from the brief and src/config_defaults.ts. The Copilot CLI `create` payload {path, file_text} is CAPTURE: the arguments of a real `create` tool call in a Copilot CLI 1.0.x session log (events.jsonl), run through the real normalizePayload. Claude Code's Write {file_path, content} is FORMAT-DERIVED from https://code.claude.com/docs/en/hooks.
describe('siblingCandidates', () => {
  const dir = path.join(FILES_DIR, 'cand')
  it.each([
    ['solver_v2.py', ['solver.py']],
    ['solver-v3.py', ['solver.py']],
    ['solverv2.py', ['solver.py']],
    ['solver_fixed.py', ['solver.py']],
    ['solver_new.ts', ['solver.ts']],
    ['solver_copy.ts', ['solver.ts']],
    ['solver_old.ts', ['solver.ts']],
    ['solver_orig.ts', ['solver.ts']],
    ['solver_backup.ts', ['solver.ts']],
    ['solver copy.ts', ['solver.ts']],
    ['solver (1).ts', ['solver.ts']],
    ['solver.py.bak', ['solver.py']],
    ['solver.py.orig', ['solver.py']],
    ['solver.py.new', ['solver.py']],
    ['solver_v2_fixed.py', ['solver_v2.py']],
    ['v2.py', []],
    ['solver.py', []],
    ['notes.bak', []],
    ['solver_v.py', []],
    ['Solver_V2.PY', ['Solver.PY']],
  ])('%s names %j', (name, expected) => {
    expect(siblingCandidates(path.join(dir, name))).toEqual(expected.map((e) => path.join(dir, e)))
  })
})

describe('sibling-copy advice', () => {
  function makePythonLines(n: number, prefix = 'line'): string {
    const lines: string[] = []
    for (let i = 0; i < n; i++) lines.push(`line_${i} = ${JSON.stringify(`${prefix} ${i}`)}`)
    return lines.join('\n') + '\n'
  }

  /** A directory (optionally nested under `parts`) holding `original` of `lines` lines. */
  function setup(original: string, lines: number, ...parts: string[]): { dir: string; original: string } {
    const dir = path.join(fs.mkdtempSync(path.join(FILES_DIR, 'sib-')), ...parts)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, original), makePythonLines(lines))
    return { dir, original: path.join(dir, original) }
  }

  /** `makePythonLines(n)` with its last line replaced, so the copy is 98% unchanged for n = 50. */
  const nearCopy = (n: number): string => makePythonLines(n - 1) + 'changed_last_line = "changed last line"\n'

  it.each([
    ['solver_v2.py', 'solver.py'],
    ['solver-v3.py', 'solver.py'],
    ['solver_fixed.py', 'solver.py'],
    ['solver_new.py', 'solver.py'],
    ['solver_copy.py', 'solver.py'],
    ['solver copy.py', 'solver.py'],
    ['solver (1).py', 'solver.py'],
    ['solver.py.bak', 'solver.py'],
  ])('advises editing the original when %s repeats %s', async (copy, original) => {
    const { dir } = setup(original, 50)
    const result = await preWriteRewriteHandler(writeEvent(path.join(dir, copy), nearCopy(50)))
    expect(result.hookType).toBe('context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('98%')
      expect(result.context).toContain('token-goat outline')
      expect(result.context).toContain('solver.py')
    }
    expect(vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'write_sibling_copy')?.[4]).toBe('unchanged_pct=98')
  })

  it('speaks once per original, not once per copy', async () => {
    const { dir } = setup('solver.py', 50)
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50)))).hookType).toBe('context')
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v3.py'), nearCopy(50)))).hookType).toBe('pass')
  })

  it('passes a copy that shares too little with the original', async () => {
    const { dir } = setup('solver.py', 50)
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), makePythonLines(50, 'other')))).hookType).toBe('pass')
  })

  it('passes when the original is below the minimum line count', async () => {
    const { dir } = setup('solver.py', 30)
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(30)))).hookType).toBe('pass')
  })

  it('passes when the file the name points at does not exist', async () => {
    const { dir } = setup('other.py', 50)
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50)))).hookType).toBe('pass')
  })

  it('passes a new file whose name is not a copy of anything', async () => {
    const { dir } = setup('solver.py', 50)
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_extra.py'), nearCopy(50)))).hookType).toBe('pass')
  })

  it.each([
    ['migrations'],
    ['versions'],
    ['fixtures'],
    ['__snapshots__'],
  ])('stays silent inside a %s directory', async (series) => {
    const { dir } = setup('solver.py', 50, series)
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50)))).hookType).toBe('pass')
  })

  it('stays silent inside an api/vN directory', async () => {
    const { dir } = setup('solver.py', 50, 'api', 'v2')
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50)))).hookType).toBe('pass')
  })

  it('stays silent inside a vN directory anywhere in the path, not only under api', async () => {
    const { dir } = setup('solver.py', 50, 'routes', 'v2')
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50)))).hookType).toBe('pass')
  })

  it('stays silent for a path matching hints.write_sibling_copy_allow', async () => {
    const cfg = defaultConfig()
    cfg.hints.write_sibling_copy_allow = ['legacy/*_v2.py']
    saveConfig(cfg)
    invalidateConfigCache()
    const { dir } = setup('solver.py', 50, 'legacy')
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50)))).hookType).toBe('pass')
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v3.py'), nearCopy(50)))).hookType).toBe('context')
  })

  it('is off when hints.write_sibling_copy is false', async () => {
    const cfg = defaultConfig()
    cfg.hints.write_sibling_copy = false
    saveConfig(cfg)
    invalidateConfigCache()
    const { dir } = setup('solver.py', 50)
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50)))).hookType).toBe('pass')
  })

  it('leaves a Write to an existing versioned file to the rewrite check', async () => {
    const { dir } = setup('solver.py', 50)
    fs.writeFileSync(path.join(dir, 'solver_v2.py'), makePythonLines(50, 'other'))
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50)))).hookType).toBe('pass')
  })

  it('lets a placeholder refusal win over the advice', async () => {
    const { dir } = setup('solver.py', 50)
    expect((await preWriteRewriteHandler(writeEvent(path.join(dir, 'solver_v2.py'), nearCopy(50) + '# ... existing code ...\n'))).hookType).toBe('deny')
  })

  it('reads a Copilot CLI create through the real payload normalization', async () => {
    const { dir } = setup('solver.py', 50)
    const wire = { tool_name: 'create', tool_input: { path: path.join(dir, 'solver_v2.py'), file_text: nearCopy(50) } }
    const normalized = normalizePayload(wire, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
    expect((await preWriteRewriteHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: normalized.tool_name, toolInput: normalized.tool_input, sessionId: 'test' }))).hookType).toBe('context')
  })
})

// Served extents (review MAJOR 2): the blind-drop refusal tells the model to run `token-goat read "file@s-e"`, so that command has to clear the guard. The Bash tool_response envelope is CAPTURE-derived from tests/hooks_real_harness_payload_shape.test.ts; the 200-line and markdown fixtures are HAND-DERIVED (line numbers computed from the generator, not from the extractor).
describe('a token-goat read or section call counts as lines the session was shown', () => {

  function postBash(command: string): Promise<unknown> {
    const raw = { cwd: FILES_DIR, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'served', stderr: '', interrupted: false, isImage: false, noOutputExpected: false } }
    return postBashHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: 'test', raw }))
  }

  function seed(name: string, body: string, shape: 'partial' | 'outline', served: Array<[number, number]>): string {
    const target = path.join(FILES_DIR, name)
    fs.writeFileSync(target, body)
    recordFileRead(target, false)
    for (const [s, e] of served) recordFileLineRange(target, s, e)
    recordReadShape('test', normalizePath(target), shape)
    return target
  }

  const TWO_HUNDRED = makeLines(200).trimEnd().split('\n')
  const dropping = (from: number, to: number, tail: string): string => [...TWO_HUNDRED.slice(0, from - 1), ...TWO_HUNDRED.slice(to), tail].join('\n') + '\n'

  it('lets a changed Write through once the named range was read, and still refuses before', async () => {
    const target = seed('ext-range.txt', TWO_HUNDRED.join('\n') + '\n', 'partial', [[1, 100]])
    expect((await preWriteRewriteHandler(writeEvent(target, dropping(150, 170, 'first attempt')))).hookType).toBe('deny')
    await postBash(`token-goat read "${normalizePath(target)}@150-170"`)
    vi.mocked(recordStat).mockClear()
    expect((await preWriteRewriteHandler(writeEvent(target, dropping(150, 170, 'second attempt, changed')))).hookType).not.toBe('deny')
    expect(vi.mocked(recordStat).mock.calls.some((c) => c[0] === 'write_blind_drop')).toBe(false)
  })

  it('still refuses when the read was narrowed by a flag, so its extent says nothing about what was shown', async () => {
    const target = seed('ext-grep.txt', TWO_HUNDRED.join('\n') + '\n', 'partial', [[1, 100]])
    await postBash(`token-goat read "${normalizePath(target)}@150-170" --grep value`)
    expect((await preWriteRewriteHandler(writeEvent(target, dropping(150, 170, 'changed')))).hookType).toBe('deny')
  })

  it('counts a section read, so the dropped section was seen', async () => {
    const doc = ['# Doc', ...Array.from({ length: 30 }, (_, i) => `intro ${i}`), '## Beta', ...Array.from({ length: 20 }, (_, i) => `beta body ${i}`), '## Gamma', ...Array.from({ length: 30 }, (_, i) => `gamma ${i}`)]
    const target = seed('ext-section.md', doc.join('\n') + '\n', 'outline', [])
    const withoutBeta = [...doc.slice(0, 31), ...doc.slice(52), 'added'].join('\n') + '\n'
    expect((await preWriteRewriteHandler(writeEvent(target, withoutBeta))).hookType).toBe('deny')
    await postBash(`token-goat section "${normalizePath(target)}::Beta"`)
    vi.mocked(recordStat).mockClear()
    expect((await preWriteRewriteHandler(writeEvent(target, withoutBeta + 'and more\n'))).hookType).not.toBe('deny')
    expect(vi.mocked(recordStat).mock.calls.some((c) => c[0] === 'write_blind_drop')).toBe(false)
  })

  it('counts a symbol read after an outline-shaped read', async () => {
    const body = ['export function alpha(): number {', ...Array.from({ length: 12 }, (_, i) => `  const a${i} = ${i}`), '  return 1', '}', '', 'export function beta(): number {', ...Array.from({ length: 12 }, (_, i) => `  const b${i} = ${i}`), '  return 2', '}']
    const target = seed('ext-symbol.ts', body.join('\n') + '\n', 'outline', [])
    const withoutAlpha = [...body.slice(15), '// added'].join('\n') + '\n'
    expect((await preWriteRewriteHandler(writeEvent(target, withoutAlpha))).hookType).toBe('deny')
    await postBash(`token-goat read "${normalizePath(target)}::alpha"`)
    vi.mocked(recordStat).mockClear()
    expect((await preWriteRewriteHandler(writeEvent(target, withoutAlpha + '// and more\n'))).hookType).not.toBe('deny')
    expect(vi.mocked(recordStat).mock.calls.some((c) => c[0] === 'write_blind_drop')).toBe(false)
  })
})

// Review MAJOR 3. The VS Code harness marker on the raw payload is how vscode_path_gate.ts decides a path is outside the workspace on every platform; the patch grammar is FORMAT-DERIVED from the Codex apply_patch tool description already used above.
describe('an apply_patch that names a path the gate declines', () => {
  it('skips that file and checks the others', async () => {
    const ws = fs.mkdtempSync(path.join(FILES_DIR, 'ws-'))
    const inside = path.join(ws, 'in.ts')
    const outside = path.join(FILES_DIR, 'declined-outside.ts')
    fs.writeFileSync(inside, 'a\nb\n')
    fs.writeFileSync(outside, 'a\nb\n')
    const patch = (file: string, added: string): string => `*** Update File: ${file}\n@@\n-b\n+${added}\n`
    const event = (command: string): HookEvent => makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput: { command }, sessionId: 'test', raw: { cwd: ws, _tg_harness: 'vscode' } })
    expect((await preWriteRewriteHandler(event('*** Begin Patch\n' + patch(outside, '// ... existing code ...') + '*** End Patch\n'))).hookType).toBe('pass')
    expect((await preWriteRewriteHandler(event('*** Begin Patch\n' + patch(inside, '// ... existing code ...') + '*** End Patch\n'))).hookType).toBe('deny')
  })
})

// Review MINOR 4. HAND-DERIVED: a thunk that throws stands for the disk read; the contract is that it is called only once a candidate line exists.
describe('findNewElisionLine reads the known text lazily', () => {
  it('never asks for it when the new text holds no candidate line', () => {
    const known = vi.fn(() => { throw new Error('read the file') })
    expect(findNewElisionLine('const a = 1\nconst b = 2\n', known)).toBeNull()
    expect(known).not.toHaveBeenCalled()
  })

  it('asks once when a candidate line exists, and clears a marker the file holds', () => {
    const known = vi.fn(() => 'x\n// ... existing code ...\n')
    expect(findNewElisionLine('// ... existing code ...\n// ... existing code ...\n', known)).toBeNull()
    expect(known).toHaveBeenCalledTimes(1)
  })
})

// Review MINOR 8. The retry passes only because the first call's "shown once" mark survived in the session store between two hook processes, so this spawns the built bundle twice (CAPTURE-shaped payload per tests/hooks_real_harness_payload_shape.test.ts) against one isolated home.
describe('the identical retry across two hook processes', () => {
  it('is refused once and then passes', () => {
    const home = fs.mkdtempSync(path.join(FILES_DIR, 'xproc-home-'))
    const proj = fs.mkdtempSync(path.join(FILES_DIR, 'xproc-proj-'))
    const env = tgIsolatedEnv(home, { TOKEN_GOAT_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude'), TEMP: home, TMP: home })
    const payload = { session_id: 'xproc-retry', hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: proj, tool_input: { file_path: path.join(proj, 'a.ts'), content: 'const a = 1\n// ... existing code ...\n' } }
    const run = (): string => runBundle(['hook', 'pre_tool_use', '--harness', 'claude'], { cwd: proj, env, input: JSON.stringify(payload), timeout: 60_000 }).stdout
    expect(run()).toContain('"decision":"block"')
    expect(run().trim()).toBe('{}')
  }, 120_000)
})

describe('Write/Edit syntax preflight', () => {
  it('rejects invalid syntax before a Write can create the target', async () => {
    const filePath = path.join(FILES_DIR, 'invalid.json')
    const result = await preWriteRewriteHandler(writeEvent(filePath, '{"value": }\n'))

    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toMatch(/line 1, column \d+.*token/)
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('rejects an Edit whose resulting TypeScript file is syntactically invalid', async () => {
    const filePath = path.join(FILES_DIR, 'edit-invalid.ts')
    fs.writeFileSync(filePath, 'const value = 1;\n')
    const event = makeHookEvent({
      eventName: 'pre_tool_use',
      toolName: 'Edit',
      toolInput: { file_path: filePath, old_string: '1', new_string: ';' },
      sessionId: 'test',
    })

    const result = await preWriteRewriteHandler(event)

    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toMatch(/line 1, column \d+.*token/)
  })

  it('allows an Edit to a committed Flow file whose unrelated line changes', async () => {
    const filePath = path.join(FILES_DIR, 'flow-unrelated.js')
    fs.writeFileSync(filePath, '// @flow\nexport opaque type ClientReferenceMetadata = string;\nconst x = 1;\n')
    const event = makeHookEvent({
      eventName: 'pre_tool_use',
      toolName: 'Edit',
      toolInput: { file_path: filePath, old_string: 'const x = 1;', new_string: 'const x = 2;' },
      sessionId: 'test',
    })

    expect((await preWriteRewriteHandler(event)).hookType).toBe('pass')
  })

  it('refuses an Edit that breaks a JavaScript file which parsed cleanly before', async () => {
    const filePath = path.join(FILES_DIR, 'edit-clean-break.js')
    fs.writeFileSync(filePath, 'const a = 1;\n')
    const event = makeHookEvent({
      eventName: 'pre_tool_use',
      toolName: 'Edit',
      toolInput: { file_path: filePath, old_string: '1', new_string: ';' },
      sessionId: 'test',
    })

    const result = await preWriteRewriteHandler(event)

    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toMatch(/line 1, column \d+.*token/)
  })

  it('refuses a new JavaScript file with a syntax error, judged on its new content alone', async () => {
    const filePath = path.join(FILES_DIR, 'new-broken.js')
    const result = await preWriteRewriteHandler(writeEvent(filePath, 'const a = ;\n'))

    expect(result.hookType).toBe('deny')
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('allows a Write that rewrites a file which already fails to parse before and after', async () => {
    const filePath = path.join(FILES_DIR, 'flow-rewrite.js')
    fs.writeFileSync(filePath, '// @flow\nexport opaque type T = string;\n')

    const result = await preWriteRewriteHandler(writeEvent(filePath, '// @flow\nexport opaque type T = number;\n'))

    expect(result.hookType).toBe('pass')
  })
})

describe('Write safety preflight', () => {
  it('rejects an obvious mock credential in production content', async () => {
    const result = await preWriteRewriteHandler(
      writeEvent(path.join(FILES_DIR, 'config.ts'), 'const API_KEY = "mock-placeholder";\n'),
    )

    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('mock-data-leak')
    if (result.hookType === 'deny') expect(result.message).toMatch(/line 1, column \d+, token/)
  })

  describe('a credential line the file already holds', () => {
    // Provenance: Claude Code Edit {file_path, old_string, new_string} and MultiEdit {file_path, edits[]} are FORMAT-DERIVED from https://code.claude.com/docs/en/hooks; the Copilot CLI edit {path, old_str, new_str} is FORMAT-DERIVED from COPILOT_CLI_INPUT_KEY_MAP in src/hooks_cli.ts, run through the real normalizePayload. The file text is HAND-DERIVED.
    const CREDENTIAL = 'export const API_KEY = "mock-placeholder"'
    const BASE = `${CREDENTIAL}\nexport const retries = 1\n`
    const seed = (name: string, text = BASE): string => {
      const target = path.join(FILES_DIR, name)
      fs.writeFileSync(target, text)
      return target
    }
    const event = (toolName: string, toolInput: Record<string, unknown>): HookEvent => makeHookEvent({ eventName: 'pre_tool_use', toolName, toolInput, sessionId: 'test' })
    const copilotEdit = (target: string, oldStr: string, newStr: string): HookEvent => {
      const wire = normalizePayload({ tool_name: 'edit', tool_input: { path: target, old_str: oldStr, new_str: newStr } }, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
      return event(wire.tool_name, wire.tool_input)
    }

    it('passes an Edit of another line, from Claude Code and Copilot CLI', async () => {
      const target = seed('held-edit.ts')
      expect((await preWriteRewriteHandler(event('Edit', { file_path: target, old_string: 'retries = 1', new_string: 'retries = 2' }))).hookType).toBe('pass')
      expect((await preWriteRewriteHandler(copilotEdit(target, 'retries = 1', 'retries = 2'))).hookType).toBe('pass')
    })

    it('passes a MultiEdit and a Write that leave the credential line as it is', async () => {
      const target = seed('held-multi.ts')
      const edits = [{ old_string: 'retries = 1', new_string: 'retries = 2' }]
      expect((await preWriteRewriteHandler(event('MultiEdit', { file_path: target, edits }))).hookType).toBe('pass')
      expect((await preWriteRewriteHandler(writeEvent(target, `${CREDENTIAL}\nexport const retries = 3\n`))).hookType).toBe('pass')
    })

    it('still refuses an edit that copies the credential to a second place', async () => {
      const target = seed('held-copy.ts')
      const added = event('Edit', { file_path: target, old_string: 'retries = 1', new_string: `retries = 1\n${CREDENTIAL}` })
      expect((await preWriteRewriteHandler(added)).hookType).toBe('deny')
      // An identical second try of one file and text passes (the rule sets retryPasses), so the Copilot CLI edit names its own file.
      const copilotTarget = seed('held-copy-copilot.ts')
      expect((await preWriteRewriteHandler(copilotEdit(copilotTarget, 'retries = 1', `retries = 1\n${CREDENTIAL}`))).hookType).toBe('deny')
      expect((await preWriteRewriteHandler(writeEvent(seed('held-copy-write.ts'), `${BASE}${CREDENTIAL}\n`))).hookType).toBe('deny')
    })

    it('still refuses a new credential, a changed credential value and a new file', async () => {
      const target = seed('held-new.ts')
      expect((await preWriteRewriteHandler(event('Edit', { file_path: target, old_string: 'retries = 1', new_string: 'retries = 1\nexport const PASSWORD = "mock-other"' }))).hookType).toBe('deny')
      expect((await preWriteRewriteHandler(event('Edit', { file_path: target, old_string: 'mock-placeholder', new_string: 'mock-changed' }))).hookType).toBe('deny')
      expect((await preWriteRewriteHandler(writeEvent(path.join(FILES_DIR, 'held-fresh.ts'), `${BASE}`))).hookType).toBe('deny')
    })
  })
})

// The credential check on a patch. Patch grammar is FORMAT-DERIVED from the V4A apply_patch description the guard's parser reads (src/write_guards.ts::patchAddedLines). Codex carries the patch under `command` (CAPTURE: tests/install_codex.test.ts), Copilot CLI and VS Code under `input` (FORMAT-DERIVED: src/hooks_cli.ts, the VS Code 1.137.0 extension.js note at PATCH_PATH_HEADERS). The credential text is HAND-DERIVED.
describe('a patch that adds a mock credential', () => {
  const KEY = 'export const API_KEY = "mock-placeholder"'
  type Host = 'codex' | 'copilot_cli' | 'vscode'
  const hosts: Host[] = ['codex', 'copilot_cli', 'vscode']
  const seed = (name: string, text: string): string => {
    const target = path.join(FILES_DIR, name)
    fs.writeFileSync(target, text)
    return target
  }
  const hostEvent = (host: Host, patch: string): HookEvent => {
    if (host === 'codex') {
      const wire = normalizePayload({ tool_name: 'apply_patch', tool_input: { command: patch } }, 'codex') as { tool_name: string; tool_input: Record<string, unknown> }
      return makeHookEvent({ eventName: 'pre_tool_use', toolName: wire.tool_name, toolInput: wire.tool_input, sessionId: 'test' })
    }
    if (host === 'copilot_cli') {
      const wire = normalizePayload({ tool_name: 'apply_patch', tool_input: { input: patch } }, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
      return makeHookEvent({ eventName: 'pre_tool_use', toolName: wire.tool_name, toolInput: wire.tool_input, sessionId: 'test' })
    }
    return makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput: { input: patch }, sessionId: 'test', raw: { cwd: FILES_DIR, _tg_harness: 'vscode' } })
  }
  const wrap = (body: string): string => `*** Begin Patch\n${body}*** End Patch\n`

  it.each(hosts)('is refused on %s', async (host) => {
    const target = seed(`patch-add-${host}.ts`, 'export const retries = 1\n')
    const result = await preWriteRewriteHandler(hostEvent(host, wrap(`*** Update File: ${target}\n@@\n-export const retries = 1\n+${KEY}\n`)))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('mock-data-leak')
  })

  it.each(hosts)('is not refused when it removes the key or keeps it as context, on %s', async (host) => {
    const target = seed(`patch-keep-${host}.ts`, `${KEY}\nexport const retries = 1\n`)
    const removes = wrap(`*** Update File: ${target}\n@@\n-${KEY}\n export const retries = 1\n+export const more = 2\n`)
    expect((await preWriteRewriteHandler(hostEvent(host, removes))).hookType).toBe('pass')
    const keeps = wrap(`*** Update File: ${target}\n@@\n ${KEY}\n-export const retries = 1\n+export const retries = 2\n`)
    expect((await preWriteRewriteHandler(hostEvent(host, keeps))).hookType).toBe('pass')
  })

  it('refuses a patch of several files when only the second adds a key, naming that file', async () => {
    const first = seed('patch-multi-a.ts', 'export const a = 1\n')
    const second = seed('patch-multi-b.ts', 'export const b = 1\n')
    const patch = wrap(`*** Update File: ${first}\n@@\n-export const a = 1\n+export const a = 2\n*** Update File: ${second}\n@@\n-export const b = 1\n+${KEY}\n`)
    const result = await preWriteRewriteHandler(hostEvent('codex', patch))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('patch-multi-b.ts')
  })

  it('reads a key on an added line whose text starts with plus or minus signs, and not on a removed line that does', async () => {
    const target = seed('patch-signs.ts', 'export const retries = 1\n')
    const added = wrap(`*** Update File: ${target}\n@@\n-export const retries = 1\n++-- ${KEY}\n`)
    expect((await preWriteRewriteHandler(hostEvent('codex', added))).hookType).toBe('deny')
    const held = seed('patch-signs-held.ts', `-- ${KEY}\nexport const retries = 1\n`)
    const removed = wrap(`*** Update File: ${held}\n@@\n--- ${KEY}\n export const retries = 1\n+export const more = 2\n`)
    expect((await preWriteRewriteHandler(hostEvent('codex', removed))).hookType).toBe('pass')
  })

  it('refuses a file the patch adds', async () => {
    const target = path.join(FILES_DIR, 'patch-new-file.ts')
    const result = await preWriteRewriteHandler(hostEvent('codex', wrap(`*** Add File: ${target}\n+${KEY}\n`)))
    expect(result.hookType).toBe('deny')
  })
})
