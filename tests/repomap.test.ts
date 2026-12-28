/** Tests for repomap module. */

import { describe, it, expect, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { listTrackedFiles } from '../src/repomap.js'
import * as util from '../src/util.js'

vi.mock('../src/util.js')

describe('repomap', () => {
  describe('listTrackedFiles', () => {
    it('parses git ls-files output into paths', () => {
      const mockResult = {
        unfinished: false,
        exitCode: 0,
        stdout: 'src/a.ts\0src/b.ts\0tests/c.ts',
        stderr: '',
      }
      vi.mocked(util.runGit).mockReturnValue(mockResult)

      const cwd = '/project'
      const files = listTrackedFiles(cwd).files

      expect(util.runGit).toHaveBeenCalledWith(['ls-files', '-z'], { cwd })
      expect(files).toHaveLength(3)
      expect(files[0]).toBe(path.join(cwd, 'src/a.ts'))
      expect(files[1]).toBe(path.join(cwd, 'src/b.ts'))
      expect(files[2]).toBe(path.join(cwd, 'tests/c.ts'))
    })

    it('splits on NUL so a name git would quote (tab, quote) arrives whole', () => {
      // HAND-DERIVED: `git ls-files -z` ends every name with NUL and never quotes; git's quoted form of this name is "tab\there.ts".
      vi.mocked(util.runGit).mockReturnValue({ unfinished: false, exitCode: 0, stdout: 'say "hi".ts\0tab\there.ts\0', stderr: '' })

      const files = listTrackedFiles('/project').files

      expect(vi.mocked(util.runGit).mock.lastCall?.[0]).toContain('-z')
      expect(files).toEqual([path.join('/project', 'say "hi".ts'), path.join('/project', 'tab\there.ts')])
    })

    it('returns empty array on git error', () => {
      const mockResult = { unfinished: false, exitCode: 128, stdout: '', stderr: 'not a git repo' }
      vi.mocked(util.runGit).mockReturnValue(mockResult)

      const files = listTrackedFiles('/project').files

      expect(files).toEqual([])
    })

    it('skips empty lines', () => {
      const mockResult = {
        unfinished: false,
        exitCode: 0,
        stdout: 'src/a.ts\0\0src/b.ts\0',
        stderr: '',
      }
      vi.mocked(util.runGit).mockReturnValue(mockResult)

      const files = listTrackedFiles('/project').files

      expect(files).toHaveLength(2)
    })

    it('resolves a single tracked file against its own directory', () => {
      // Regression: git cannot chdir into a file, so `runGit(['ls-files'], { cwd: <file> })` exited non-zero and a genuinely tracked file was reported as "no tracked files found under '<path>' (is it a git repo?)" by `token-goat index <file>`.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repomap-'))
      const file = path.join(dir, 'campaign-detectors.js')
      fs.writeFileSync(file, 'export const a = 1\n')
      vi.mocked(util.runGit).mockReturnValue({ unfinished: false, exitCode: 0, stdout: 'campaign-detectors.js\0', stderr: '' })

      const files = listTrackedFiles(file).files

      expect(util.runGit).toHaveBeenCalledWith(['ls-files', '-z', '--error-unmatch', '--', 'campaign-detectors.js'], { cwd: dir })
      expect(files).toEqual([file])
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('returns nothing for a single file that exists but is untracked', () => {
      // --error-unmatch is what makes an untracked path a non-zero exit rather than empty-but-successful output, so the caller still refuses instead of silently indexing nothing.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repomap-'))
      const file = path.join(dir, 'untracked.js')
      fs.writeFileSync(file, 'export const a = 1\n')
      vi.mocked(util.runGit).mockReturnValue({ unfinished: false, exitCode: 1, stdout: '', stderr: 'did not match any file(s) known to git' })

      expect(listTrackedFiles(file).files).toEqual([])
      // Asserted explicitly: without the flag git would exit 0 and list the directory's other tracked files, so the empty result above alone does not prove the flag survived.
      expect(vi.mocked(util.runGit).mock.lastCall?.[0]).toContain('--error-unmatch')
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('handles exception gracefully', () => {
      vi.mocked(util.runGit).mockImplementation(() => {
        throw new Error('test error')
      })

      const files = listTrackedFiles('/project').files

      expect(files).toEqual([])
    })
  })
})
