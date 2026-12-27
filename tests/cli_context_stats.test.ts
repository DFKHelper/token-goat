import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import type * as NodeOs from 'node:os'
import type * as ConfirmApply from '../src/confirm_apply.js'

// vi.mock is hoisted -- wrap homedir (still delegating to the real implementation by default) so the leading-dash-stripping regression test below can force a controlled homedir without touching Node's non-configurable os module properties directly (vi.spyOn on a builtin fails).
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

// A recorder in front of the real confirmAndApply: it delegates unless a test sets a replacement, so the JSON-mode question row never reaches a real stdin prompt.
const confirmCalls = vi.hoisted(() => ({ replacement: null as null | ((...a: unknown[]) => unknown), count: 0 }))
vi.mock('../src/confirm_apply.js', async (importOriginal) => {
  const original = await importOriginal<typeof ConfirmApply>()
  return {
    ...original,
    confirmAndApply: (...args: Parameters<typeof original.confirmAndApply>) => {
      confirmCalls.count++
      return confirmCalls.replacement !== null ? confirmCalls.replacement(...args) : original.confirmAndApply(...args)
    },
  }
})

import { tok, findClaudeMdFiles, findMemoryMd, runContextStats } from '../src/cli_context_stats.js'
import { canonicalize } from '../src/project.js'

describe('cli_context_stats', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ctx-stats-'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  // ---- tok ----------------------------------------------------------------

  describe('tok', () => {
    it('returns bytes / 4 for a file', () => {
      const f = path.join(tempDir, 'file.txt')
      fs.writeFileSync(f, 'x'.repeat(400))
      expect(tok(f)).toBe(100)
    })

    it('returns 0 for a missing file', () => {
      expect(tok(path.join(tempDir, 'missing.txt'))).toBe(0)
    })

    it('floors fractional bytes', () => {
      const f = path.join(tempDir, 'odd.txt')
      fs.writeFileSync(f, 'abc') // 3 bytes → floor(3/4) = 0
      expect(tok(f)).toBe(0)
    })

    it('handles an empty file', () => {
      const f = path.join(tempDir, 'empty.txt')
      fs.writeFileSync(f, '')
      expect(tok(f)).toBe(0)
    })
  })

  // ---- findClaudeMdFiles --------------------------------------------------

  describe('findClaudeMdFiles', () => {
    it('finds CLAUDE.md in the project root', () => {
      const project = path.join(tempDir, 'project')
      fs.mkdirSync(project)
      const md = path.join(project, 'CLAUDE.md')
      fs.writeFileSync(md, '# test')

      const found = findClaudeMdFiles(project)
      expect(found).toContain(md)
    })

    it('walks up the directory tree', () => {
      const parent = path.join(tempDir, 'parent')
      const child = path.join(parent, 'child')
      fs.mkdirSync(child, { recursive: true })

      const parentMd = path.join(parent, 'CLAUDE.md')
      fs.writeFileSync(parentMd, '# parent')

      const found = findClaudeMdFiles(child)
      expect(found).toContain(parentMd)
    })

    it('returns empty array when no CLAUDE.md exists in subtree', () => {
      const project = path.join(tempDir, 'clean')
      fs.mkdirSync(project)
      // findClaudeMdFiles will still check ~/.claude/CLAUDE.md; only assert the tempDir file is not found
      const found = findClaudeMdFiles(project)
      const inTemp = found.filter((f) => f.startsWith(tempDir))
      expect(inTemp).toHaveLength(0)
    })

    it('deduplicates the global ~/.claude/CLAUDE.md', () => {
      // If ~/.claude/CLAUDE.md happened to be on the walk-up path, ensure it appears only once (hard to reproduce deterministically, so we just verify uniqueness in a controlled tree).
      const project = path.join(tempDir, 'proj')
      fs.mkdirSync(project)
      const found = findClaudeMdFiles(project)
      const unique = new Set(found)
      expect(found.length).toBe(unique.size)
    })
  })

  // ---- findMemoryMd -------------------------------------------------------

  describe('findMemoryMd', () => {
    it('returns null when projects dir does not exist', () => {
      // In a tempDir that has no .claude/projects/ structure
      expect(findMemoryMd(tempDir)).toBeNull()
    })

    it('finds MEMORY.md under the slugified project dir', () => {
      const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
      homedirMock.mockReturnValueOnce(tempDir)

      const projectRoot = path.join(tempDir, 'my-project')
      fs.mkdirSync(projectRoot)

      // Real Claude Code convention: every non-alphanumeric char becomes '-', no trim.
      const slug = path.resolve(projectRoot).replace(/[^A-Za-z0-9]/g, '-')
      const memDir = path.join(tempDir, '.claude', 'projects', slug, 'memory')
      fs.mkdirSync(memDir, { recursive: true })
      const memFile = path.join(memDir, 'MEMORY.md')
      fs.writeFileSync(memFile, '# Memory')

      expect(findMemoryMd(projectRoot)).toBe(memFile)
    })

    it('finds MEMORY.md when the projects dir is named after the real path but the caller passes a link spelling', () => {
      const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
      homedirMock.mockReturnValueOnce(tempDir)

      // The same directory has more than one valid spelling, and Claude Code named the projects dir after whichever one it saw. This is not exotic: macOS os.tmpdir() lives under /var, a symlink to /private/var, and GitHub's Windows runners hand out 8.3 short names like RUNNER~1 -- so CI hit exactly this and the real MEMORY.md went unfound. A junction reproduces it on every platform without needing symlink privileges on Windows.
      const realRoot = path.join(tempDir, 'real-project')
      fs.mkdirSync(realRoot)
      const linkRoot = path.join(tempDir, 'link-project')
      fs.symlinkSync(realRoot, linkRoot, 'junction')

      // Name the projects dir after the REAL path, then look it up by the LINK spelling.
      const slug = fs.realpathSync.native(realRoot).replace(/[^A-Za-z0-9]/g, '-')
      const memDir = path.join(tempDir, '.claude', 'projects', slug, 'memory')
      fs.mkdirSync(memDir, { recursive: true })
      const memFile = path.join(memDir, 'MEMORY.md')
      fs.writeFileSync(memFile, '# Memory')

      expect(path.resolve(linkRoot)).not.toBe(fs.realpathSync.native(linkRoot))
      expect(findMemoryMd(linkRoot)).toBe(memFile)
    })

    it('finds MEMORY.md via an alternate root when the caller already canonicalized the spelling away', () => {
      // Deliberately no homedir mock: this case passes homeDir explicitly, and a queued mockReturnValueOnce that nothing consumes is dequeued by the NEXT test instead, handing it a stale tempDir from a previous beforeEach. The reverse of the junction case above, and the one CI actually hit on macOS and Windows: resolveProjectRoot canonicalizes (/var -> /private/var, RUNNER~1 -> runneradmin) BEFORE findMemoryMd sees the path, so the pre-canonical spelling Claude Code named the dir after is unrecoverable from the argument alone. It has to be passed through. Uses a synthetic pair so the assertion holds on every platform rather than only where that transform exists.
      const asSeenRoot = path.join(tempDir, 'var', 'my-project')
      const canonicalRoot = path.join(tempDir, 'private', 'var', 'my-project')

      const slug = path.resolve(asSeenRoot).replace(/[^A-Za-z0-9]/g, '-')
      const memDir = path.join(tempDir, '.claude', 'projects', slug, 'memory')
      fs.mkdirSync(memDir, { recursive: true })
      const memFile = path.join(memDir, 'MEMORY.md')
      fs.writeFileSync(memFile, '# Memory')

      expect(findMemoryMd(canonicalRoot, tempDir)).toBeNull()
      expect(findMemoryMd(canonicalRoot, tempDir, [asSeenRoot])).toBe(memFile)
    })

    it('does not strip a leading dash that is genuinely part of the slug (fail-on-buggy: leading-dash trim mismatches the real Claude Code project-dir naming convention)', () => {
      const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
      homedirMock.mockReturnValueOnce(tempDir)

      // A UNC-style root resolves to a path starting with two backslashes on Windows, which become two leading dashes once slugified -- exactly the case the old leading/trailing dash trim silently mangled.
      const projectRoot = '\\\\server\\share\\myproject'
      const resolvedRoot = path.resolve(projectRoot)
      const slug = resolvedRoot.replace(/[^A-Za-z0-9]/g, '-')
      expect(slug.startsWith('-')).toBe(true)

      const memDir = path.join(tempDir, '.claude', 'projects', slug, 'memory')
      fs.mkdirSync(memDir, { recursive: true })
      const memFile = path.join(memDir, 'MEMORY.md')
      fs.writeFileSync(memFile, '# Memory')

      expect(findMemoryMd(projectRoot)).toBe(memFile)
    })

    it('does not fall back to other projects memory files', () => {
      // This tests the fix for dead code in the fallback loop. findMemoryMd should NOT return memory files from other projects. If the exact slug match doesn't exist, it should return null.
      const projectRoot = path.join(tempDir, 'no-memory-project')
      fs.mkdirSync(projectRoot)
      expect(findMemoryMd(projectRoot)).toBeNull()
    })
  })

  // ---- runContextStats ----------------------------------------------------

  describe('runContextStats', () => {
    it('emits JSON when json flag is set', async () => {
      const project = path.join(tempDir, 'proj')
      fs.mkdirSync(project)

      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        await runContextStats({ project, json: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      const parsed = JSON.parse(output) as { total_tokens: number }
      expect(typeof parsed.total_tokens).toBe('number')
    })

    it('includes project CLAUDE.md in JSON output', async () => {
      const project = path.join(tempDir, 'proj2')
      fs.mkdirSync(project)
      fs.writeFileSync(path.join(project, 'CLAUDE.md'), 'x'.repeat(400))

      // Pin homedir to the isolated tempDir (no .claude/CLAUDE.md there) so claude_md_total is a pure function of this fixture. Without this, findClaudeMdFiles also folds in the *real* developer's ~/.claude/CLAUDE.md (see src/cli_context_stats.ts), which is machine-specific and absent entirely on a fresh CI runner -- an exact pin against the unmocked value would be right on one machine and wrong everywhere else, including CI.
      const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
      homedirMock.mockReturnValue(tempDir)

      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        await runContextStats({ project, json: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      // 400-byte fixture file / 4 = 100 tokens (see tok() in src/cli_context_stats.ts).
      const parsed = JSON.parse(output) as { claude_md_total: number }
      expect(parsed.claude_md_total).toBe(100)
    })

    it('--fix actually prunes MEMORY.md via memory_prune (not a no-op)', async () => {
      // runContextStats resolves os.homedir() once and passes it to both scans.
      const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
      homedirMock.mockReturnValueOnce(tempDir)

      const projectRoot = path.join(tempDir, 'fix-project')
      fs.mkdirSync(projectRoot)

      // runContextStats routes projectRoot through resolveProjectRoot() (src/project.ts), which canonicalizes it -- including 8.3 short-name expansion on a Windows machine whose %TEMP% is pinned to short form (e.g. CI's RUNNER~1) -- before findMemoryMd ever sees it. The expected slug here must be derived the same way, not via a raw path.resolve() of the un-canonicalized projectRoot.
      const slug = path.resolve(canonicalize(projectRoot)).replace(/[^A-Za-z0-9]/g, '-')
      const memDir = path.join(tempDir, '.claude', 'projects', slug, 'memory')
      fs.mkdirSync(memDir, { recursive: true })
      const memFile = path.join(memDir, 'MEMORY.md')
      // A dead-link entry (target file does not exist) that pruneIndex should drop.
      fs.writeFileSync(memFile, '- [Stale entry](missing-target.md)\n')

      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        await runContextStats({ project: projectRoot, fix: true, yes: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      // The bug: --fix used to print a hardcoded "not yet implemented" message and never touched MEMORY.md. Assert it actually delegated to memory_prune and rewrote the file.
      expect(output).not.toContain('not yet implemented')
      expect(output).toContain('[--fix] Pruned MEMORY.md')
      expect(output).toContain('removed 1 dead-link entry')
      expect(output).not.toContain('1 dead-link entries')
      const rewritten = fs.readFileSync(memFile, 'utf-8')
      expect(rewritten).not.toContain('Stale entry')
    })

    it('--fix with --json applies the fix first and reports it in the JSON', async () => {
      // HAND-DERIVED: a dead-link entry is the one thing pruneIndex drops from this fixture.
      const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
      homedirMock.mockReturnValue(tempDir)
      const projectRoot = path.join(tempDir, 'fix-json-project')
      fs.mkdirSync(projectRoot)
      const slug = path.resolve(canonicalize(projectRoot)).replace(/[^A-Za-z0-9]/g, '-')
      const memDir = path.join(tempDir, '.claude', 'projects', slug, 'memory')
      fs.mkdirSync(memDir, { recursive: true })
      const memFile = path.join(memDir, 'MEMORY.md')
      fs.writeFileSync(memFile, '- [Stale entry](missing-target.md)\n')

      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        await runContextStats({ project: projectRoot, fix: true, yes: true, json: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
        homedirMock.mockReset()
      }

      expect(fs.readFileSync(memFile, 'utf-8')).not.toContain('Stale entry')
      const parsed = JSON.parse(output) as { fix?: { status: string; removed_dead: number } }
      expect(parsed.fix?.status).toBe('pruned')
      expect(parsed.fix?.removed_dead).toBe(1)
    })

    it('--fix with --json and no --yes never asks a question: status skipped, file untouched, one JSON document', async () => {
      // HAND-DERIVED: in JSON mode the diff preview is hidden, so a y/n question at a terminal would appear with no preview and break the one-document stdout.
      const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
      homedirMock.mockReturnValue(tempDir)
      const projectRoot = path.join(tempDir, 'fix-json-ask-project')
      fs.mkdirSync(projectRoot)
      const slug = path.resolve(canonicalize(projectRoot)).replace(/[^A-Za-z0-9]/g, '-')
      const memDir = path.join(tempDir, '.claude', 'projects', slug, 'memory')
      fs.mkdirSync(memDir, { recursive: true })
      const memFile = path.join(memDir, 'MEMORY.md')
      const original = '- [Stale entry](missing-target.md)\n'
      fs.writeFileSync(memFile, original)

      const origIsTTY = process.stdin.isTTY
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
      confirmCalls.count = 0
      confirmCalls.replacement = () => Promise.resolve({ applied: [], skipped: [], dryRun: false })

      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        await runContextStats({ project: projectRoot, fix: true, json: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
        Object.defineProperty(process.stdin, 'isTTY', { value: origIsTTY, configurable: true })
        confirmCalls.replacement = null
        homedirMock.mockReset()
      }

      expect(confirmCalls.count).toBe(0)
      expect(fs.readFileSync(memFile, 'utf-8')).toBe(original)
      const parsed = JSON.parse(output) as { fix?: { status: string } }
      expect(parsed.fix?.status).toBe('skipped')
    })

    it('--fix without --yes on a non-TTY stdin is a dry run: reports and does not write', async () => {
      const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
      homedirMock.mockReturnValueOnce(tempDir)

      const projectRoot = path.join(tempDir, 'fix-dryrun-project')
      fs.mkdirSync(projectRoot)

      const slug = path.resolve(canonicalize(projectRoot)).replace(/[^A-Za-z0-9]/g, '-')
      const memDir = path.join(tempDir, '.claude', 'projects', slug, 'memory')
      fs.mkdirSync(memDir, { recursive: true })
      const memFile = path.join(memDir, 'MEMORY.md')
      const original = '- [Stale entry](missing-target.md)\n'
      fs.writeFileSync(memFile, original)

      const origIsTTY = process.stdin.isTTY
      Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true })

      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        await runContextStats({ project: projectRoot, fix: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
        Object.defineProperty(process.stdin, 'isTTY', { value: origIsTTY, configurable: true })
      }

      expect(output).not.toContain('[--fix] Pruned MEMORY.md')
      expect(output).toMatch(/Dry run|Skipped/)
      expect(fs.readFileSync(memFile, 'utf-8')).toBe(original)
    })

    it('--fix reports nothing to prune when no MEMORY.md exists', async () => {
      const project = path.join(tempDir, 'fix-no-memory')
      fs.mkdirSync(project)

      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        await runContextStats({ project, fix: true })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      expect(output).not.toContain('not yet implemented')
      expect(output).toContain('[--fix] No MEMORY.md found; nothing to prune.')
    })

    it('prints human-readable output by default', async () => {
      const project = path.join(tempDir, 'proj3')
      fs.mkdirSync(project)

      let output = ''
      const orig = process.stdout.write.bind(process.stdout)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(process.stdout as any).write = (s: string) => { output += s; return true }
      try {
        await runContextStats({ project })
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(process.stdout as any).write = orig
      }

      expect(output).toContain('context-stats')
      expect(output).toContain('CLAUDE.md')
    })
  })
})
