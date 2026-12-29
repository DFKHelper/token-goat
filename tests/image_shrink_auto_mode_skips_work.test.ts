/** On Claude Code in `auto` permission mode the shrink hook decoded, re-encoded and wrote a cache entry plus a temporary copy, and only then did permissionNeutralRewrite answer null (auto mode always skips a rewrite), so every large image Read paid for a shrink that was thrown away. The mode is now asked before any decode or write. PROVENANCE: FORMAT-DERIVED. The PreToolUse envelope (`permission_mode` "auto", `tool_name` "Read", `tool_input.file_path`, `cwd`) is the one https://code.claude.com/docs/en/hooks documents, and "auto mode always skips" is the rule decideRewrite states in src/rewrite_permission.ts, whose reason is the auto-mode classifier reviewing the call (https://code.claude.com/docs/en/permissions). The Copilot CLI row carries the payload its shim hands the handler after the tool-name remap (tests/image_shrink.test.ts, the Copilot CLI view case); it has no `permission_mode`. The image is random noise generated here (HAND-DERIVED), large enough to qualify for a shrink. Decodes are counted on the codec seam, files by listing the cache and temporary directories. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'

import * as codecs from '../src/image_codecs.js'
import { preReadImageHandler } from '../src/image_shrink.js'
import { loadHiddenRuleCheck } from '../src/rewrite_permission.js'
import type { HookEvent } from '../src/hook_registry.js'
import { makeHookEvent } from './helpers/hook-event.js'

vi.mock('../src/image_codecs.js', async (importOriginal) => {
  const real = await importOriginal<typeof codecs>()
  return { ...real, decodeJpeg: vi.fn(real.decodeJpeg) }
})

const TEMP_KEYS = ['TEMP', 'TMP', 'TMPDIR'] as const
const ENV_KEYS = [...TEMP_KEYS, 'TOKEN_GOAT_HOME', 'TOKEN_GOAT_HARNESS_OVERRIDE', 'CLAUDE_CODE_ENTRYPOINT'] as const
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

let root: string
let image: string
let copies: string

function readEvent(permissionMode: string | undefined): HookEvent {
  const raw: Record<string, unknown> = { cwd: path.dirname(image) }
  if (permissionMode !== undefined) raw['permission_mode'] = permissionMode
  return makeHookEvent({ toolName: 'Read', toolInput: { file_path: image }, raw })
}

function filesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

function cacheDir(): string {
  return path.join(String(process.env['TOKEN_GOAT_HOME']), 'image_shrink_cache')
}

function freshHome(): void {
  process.env['TOKEN_GOAT_HOME'] = fs.mkdtempSync(path.join(root, 'home-'))
  vi.mocked(codecs.decodeJpeg).mockClear()
}

function decodes(): number {
  return vi.mocked(codecs.decodeJpeg).mock.calls.length
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shrink-auto-'))
  const side = 3000
  const noise = Buffer.allocUnsafe(side * side * 3)
  for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(Math.random() * 256)
  image = path.join(root, 'shot.jpg')
  fs.writeFileSync(image, await sharp(noise, { raw: { width: side, height: side, channels: 3 } }).jpeg({ quality: 100 }).toBuffer())
  await loadHiddenRuleCheck()
})

beforeEach(() => {
  process.env['TOKEN_GOAT_HOME'] = fs.mkdtempSync(path.join(root, 'home-'))
  copies = fs.mkdtempSync(path.join(root, 'copies-'))
  for (const k of TEMP_KEYS) process.env[k] = copies
  // A host that passes its own flags where token-goat cannot see them (the accepted limit in docs/security.md).
  process.env['CLAUDE_CODE_ENTRYPOINT'] = 'claude-vscode'
  vi.mocked(codecs.decodeJpeg).mockClear()
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('image shrink in Claude Code auto permission mode', () => {
  it('decodes nothing and leaves no cache entry or temporary copy', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    const out = await preReadImageHandler(readEvent('auto'))
    expect(out.hookType).toBe('pass')
    expect(decodes()).toBe(0)
    expect(filesIn(cacheDir())).toEqual([])
    expect(filesIn(copies)).toEqual([])
  })

  it('still delivers the shrunk copy in default mode', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    const out = await preReadImageHandler(readEvent('default'))
    expect(out.hookType).toBe('rewriteInput')
    expect(decodes()).toBeGreaterThan(0)
    expect(filesIn(cacheDir()).length).toBe(1)
    expect(filesIn(copies).length).toBe(1)
  })

  it('still delivers the shrunk copy in bypassPermissions mode', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    const out = await preReadImageHandler(readEvent('bypassPermissions'))
    // Whether it ships depends on rule sources the hook cannot read, not on the shrunk file, so this row pins only that the work is still done.
    expect(out.hookType === 'rewriteInput' || out.hookType === 'pass').toBe(true)
    expect(decodes()).toBeGreaterThan(0)
  })

  it('leaves a Copilot CLI answer as it was, whatever mode the payload names', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    const absent = await preReadImageHandler(readEvent(undefined))
    const decodedWithout = decodes()
    freshHome()
    const named = await preReadImageHandler(readEvent('auto'))
    expect(named.hookType).toBe(absent.hookType)
    expect(decodes()).toBe(decodedWithout)
  })
})
