// The saved-output folder comes from the transcript path the host sends, so a `cd` in the command (which moves the working folder) does not make the saved file unreadable. HAND-DERIVED: the layout <projects>/<project>/<session>.jsonl beside <session>/tool-results/ is the one the existing reader builds from the working folder.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { projectTranscriptsDir } from '../src/claude_config_dir.js'
import { readPersistedBashOutput } from '../src/hooks_bash_post.js'

const SID = 'sess-transcript-root'
const BODY = 'saved output line\n'.repeat(20)

let base: string
let projectDir: string
let toolResults: string
let transcript: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'tg-persist-'))
  projectDir = join(base, 'projects', 'proj-a')
  toolResults = join(projectDir, SID, 'tool-results')
  mkdirSync(toolResults, { recursive: true })
  transcript = join(projectDir, `${SID}.jsonl`)
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function resp(file: string, size: number): Record<string, unknown> {
  return { persistedOutputPath: file, persistedOutputSize: size }
}

describe('readPersistedBashOutput with a transcript path', () => {
  it('reads the saved file although the working folder moved elsewhere', () => {
    const file = join(toolResults, 'out.txt')
    writeFileSync(file, BODY)
    const elsewhere = join(base, 'somewhere', 'else')
    mkdirSync(elsewhere, { recursive: true })
    expect(readPersistedBashOutput(resp(file, BODY.length), elsewhere, SID, transcript)).toBe(BODY)
  })

  it('still refuses a path outside that folder', () => {
    const outside = join(projectDir, 'other.txt')
    writeFileSync(outside, BODY)
    expect(readPersistedBashOutput(resp(outside, BODY.length), base, SID, transcript)).toBeNull()
  })

  it('still refuses a link that leads out of that folder', () => {
    const target = join(base, 'secret')
    mkdirSync(target)
    writeFileSync(join(target, 'out.txt'), BODY)
    symlinkSync(target, join(toolResults, 'sub'), 'junction')
    expect(readPersistedBashOutput(resp(join(toolResults, 'sub', 'out.txt'), BODY.length), base, SID, transcript)).toBeNull()
  })

  describe('a transcript path that names a deeper transcript', () => {
    let prevConfigDir: string | undefined
    let cwdProject: string
    let cwd: string
    beforeEach(() => {
      prevConfigDir = process.env['CLAUDE_CONFIG_DIR']
      process.env['CLAUDE_CONFIG_DIR'] = join(base, 'cfg')
      cwd = join(base, 'work')
      mkdirSync(cwd, { recursive: true })
      cwdProject = projectTranscriptsDir(cwd)
      mkdirSync(join(cwdProject, SID, 'tool-results'), { recursive: true })
    })
    afterEach(() => {
      if (prevConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
      else process.env['CLAUDE_CONFIG_DIR'] = prevConfigDir
    })

    it('reads a file under the working folder\'s session folder when the transcript is a sub-agent one', () => {
      const file = join(cwdProject, SID, 'tool-results', 'out.txt')
      writeFileSync(file, BODY)
      const subTranscript = join(cwdProject, SID, 'subagents', 'agent-1.jsonl')
      expect(readPersistedBashOutput(resp(file, BODY.length), cwd, SID, subTranscript)).toBe(BODY)
    })

    it('still reads a file in the folder the transcript path names', () => {
      const file = join(toolResults, 'out.txt')
      writeFileSync(file, BODY)
      expect(readPersistedBashOutput(resp(file, BODY.length), cwd, SID, transcript)).toBe(BODY)
    })

    it('refuses a file outside both folders, and a link out of either', () => {
      const outside = join(base, 'outside.txt')
      writeFileSync(outside, BODY)
      expect(readPersistedBashOutput(resp(outside, BODY.length), cwd, SID, transcript)).toBeNull()
      const target = join(base, 'secret2')
      mkdirSync(target)
      writeFileSync(join(target, 'out.txt'), BODY)
      symlinkSync(target, join(cwdProject, SID, 'tool-results', 'sub'), 'junction')
      expect(readPersistedBashOutput(resp(join(cwdProject, SID, 'tool-results', 'sub', 'out.txt'), BODY.length), cwd, SID, transcript)).toBeNull()
    })
  })

  it('without a transcript path keeps the working-folder check, which a moved folder fails', () => {
    const file = join(toolResults, 'out.txt')
    writeFileSync(file, BODY)
    expect(readPersistedBashOutput(resp(file, BODY.length), join(base, 'x'), SID)).toBeNull()
  })
})
