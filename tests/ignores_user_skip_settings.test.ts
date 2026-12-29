// `ignores` names the skip settings a user can change (indexing.skip_dirs, skip_files, skip_minified, large_file_skip_kb) and where each value comes from, in text and in JSON.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { configPath } from '../src/constants.js'
import { cmdIgnores } from '../src/text_commands.js'

let root: string
let cwd: string
let written: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ignores-user-'))
  cwd = process.cwd()
  process.chdir(root)
  written = ''
  fs.rmSync(configPath(), { force: true })
  invalidateConfigCache()
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    written += String(chunk)
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(cwd)
  fs.rmSync(configPath(), { force: true })
  invalidateConfigCache()
  fs.rmSync(root, { recursive: true, force: true })
})

// HAND-DERIVED: the user file sets two of the four keys; the directory name carries a bell (U+0007), which only the display-safe helper makes visible.
const USER_TOML = '[indexing]\nskip_dirs = ["generated", "gen\\u0007dir"]\nlarge_file_skip_kb = 99\n'

function writeUserConfig(text: string): void {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true })
  fs.writeFileSync(configPath(), text)
  invalidateConfigCache()
}

describe('ignores lists the user skip settings and their source', () => {
  it('names each setting with its value and says the user file or default set it', () => {
    writeUserConfig(USER_TOML)

    cmdIgnores({})

    expect(written).toMatch(/indexing\.skip_dirs: \["generated",.*config\.toml or built-in default/)
    expect(written).toContain('indexing.large_file_skip_kb: 99')
    expect(written).toContain('indexing.skip_files: ["coverage.json","coverage-final.json"]')
    expect(written).toContain('indexing.skip_minified: true')
  })

  it('prints a control character in a setting visibly, never raw', () => {
    writeUserConfig(USER_TOML)

    cmdIgnores({})

    expect(written).not.toContain('\u0007')
    expect(written).toContain('gen\\u0007dir')
  })

  it('says a project file cannot change them, rather than listing its value as in effect', () => {
    fs.writeFileSync(path.join(root, '.token-goat.toml'), '[indexing]\nskip_dirs = ["fromproject"]\n')

    cmdIgnores({})

    expect(written).toMatch(/indexing\.skip_dirs: \[\].*\.token-goat\.toml sets \["fromproject"\].*not in effect/)
  })

  it('carries the same four settings and sources in the JSON report', () => {
    writeUserConfig(USER_TOML)

    cmdIgnores({ json: true })

    const report = JSON.parse(written) as { userSkipSettings: Record<string, { value: unknown; source: string }> }
    const s = report.userSkipSettings
    expect(Object.keys(s).sort()).toEqual(['large_file_skip_kb', 'skip_dirs', 'skip_files', 'skip_minified'])
    expect(s['skip_dirs']!.value).toEqual(['generated', 'gen\u0007dir'])
    expect(s['large_file_skip_kb']!.value).toBe(99)
    expect(s['skip_minified']!.source).toBe('global')
    expect(written).not.toContain('\u0007')
  })
})
