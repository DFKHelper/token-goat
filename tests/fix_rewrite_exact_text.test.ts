import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as NodeOs from 'node:os'
import type * as MemoryPrune from '../src/memory_prune.js'

// vi.mock is hoisted: the home folder is a fake one, and the step that runs between the audit and the write is injected, so no test waits on a clock.
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})
const between = vi.hoisted(() => ({ step: null as (() => void) | null }))
vi.mock('../src/memory_prune.js', async (importOriginal) => {
  const original = await importOriginal<typeof MemoryPrune>()
  return {
    ...original,
    findContentDuplicates: async (...args: Parameters<typeof original.findContentDuplicates>) => {
      const out = await original.findContentDuplicates(...args)
      between.step?.()
      return out
    },
    pruneIndex: (...args: Parameters<typeof original.pruneIndex>) => {
      const out = original.pruneIndex(...args)
      between.step?.()
      return out
    },
  }
})

import { confirmAndApply } from '../src/confirm_apply.js'
import { runMemoryCommand } from '../src/cli_memory.js'
import { runContextStats } from '../src/cli_context_stats.js'
import { canonicalize } from '../src/project.js'

function captureStdout(): { text: () => string; restore: () => void } {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf-8'))
    return true
  })
  return { text: () => chunks.join(''), restore: () => spy.mockRestore() }
}

describe('a rewrite never loses a letter of the file', () => {
  let tempDir: string
  let fakeHome: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-exact-text-'))
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-exact-home-'))
    ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(fakeHome)
    process.exitCode = undefined
  })

  afterEach(() => {
    between.step = null
    process.exitCode = undefined
    ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReset()
    fs.rmSync(tempDir, { recursive: true, force: true })
    fs.rmSync(fakeHome, { recursive: true, force: true })
  })

  // HAND-DERIVED: 0xE9 alone is Latin-1 e-acute and is not a valid UTF-8 sequence.
  const latin1 = Buffer.concat([Buffer.from('# Rules\n\nDo the caf'), Buffer.from([0xe9]), Buffer.from('.\n\nDo the caf'), Buffer.from([0xe9]), Buffer.from('.\n')])

  it('confirmAndApply refuses a file that is not valid UTF-8 and leaves its bytes', async () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    fs.writeFileSync(file, latin1)
    const before = latin1.toString('utf-8')
    const out: string[] = []
    const result = await confirmAndApply([{ path: file, before, after: before.replace('\n\nDo the caf\ufffd.\n', '\n') }], { yes: true, write: (t) => out.push(t) })
    expect(fs.readFileSync(file).equals(latin1)).toBe(true)
    expect(result.applied).toEqual([])
    expect(result.failed.map((c) => c.path)).toEqual([file])
    expect(out.join('')).toContain(file)
  })

  it('memory --fix --yes on a Latin-1 CLAUDE.md names the file, exits 1 and keeps the bytes', async () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    fs.writeFileSync(file, latin1)
    const cap = captureStdout()
    try {
      await runMemoryCommand({ project: tempDir, fix: true, yes: true })
    } finally {
      cap.restore()
    }
    expect(fs.readFileSync(file).equals(latin1)).toBe(true)
    expect(cap.text()).toContain('is not valid UTF-8')
    expect(process.exitCode).toBe(1)
  })

  it('memory --fix removes the lines the audit saw, and refuses when the file changed after it', async () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    fs.writeFileSync(file, '# Rules\n\nDo the thing.\n\nDo the thing.\n', 'utf-8')
    const slug = path.resolve(canonicalize(tempDir)).replace(/[^A-Za-z0-9]/g, '-')
    const memDir = path.join(fakeHome, '.claude', 'projects', slug, 'memory')
    fs.mkdirSync(memDir, { recursive: true })
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '# Index\n', 'utf-8')
    const changed = 'A new first line.\n# Rules\n\nDo the thing.\n\nDo the thing.\n'
    between.step = () => { fs.writeFileSync(file, changed, 'utf-8') }
    const cap = captureStdout()
    try {
      await runMemoryCommand({ project: tempDir, fix: true, yes: true })
    } finally {
      cap.restore()
    }
    expect(fs.readFileSync(file, 'utf-8')).toBe(changed)
    expect(cap.text()).toContain('the file changed after the preview')
  })

  it('context-stats --fix writes the text it pruned, and refuses when MEMORY.md changed after', async () => {
    const project = path.join(tempDir, 'proj')
    fs.mkdirSync(project)
    const slug = path.resolve(canonicalize(project)).replace(/[^A-Za-z0-9]/g, '-')
    const memDir = path.join(fakeHome, '.claude', 'projects', slug, 'memory')
    fs.mkdirSync(memDir, { recursive: true })
    const memFile = path.join(memDir, 'MEMORY.md')
    fs.writeFileSync(memFile, '- [Stale entry](missing-target.md)\n', 'utf-8')
    const changed = '- [Stale entry](missing-target.md)\nA late note.\n'
    between.step = () => { fs.writeFileSync(memFile, changed, 'utf-8') }
    const cap = captureStdout()
    try {
      await runContextStats({ project, fix: true, yes: true })
    } finally {
      cap.restore()
    }
    expect(fs.readFileSync(memFile, 'utf-8')).toBe(changed)
    expect(cap.text()).toContain('the file changed after the preview')
  })
})
