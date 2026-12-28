/** Aider loads no conventions file by itself: its guide asks for `--read` or a `read:` line in `.aider.conf.yml`, so the install prints that line unless the config already names the file. PROVENANCE: FORMAT-DERIVED from https://aider.chat/docs/usage/conventions.html and https://aider.chat/docs/config/aider_conf.html as cited in the 401-P57 report (bug 7); file names are HAND-DERIVED. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installAider } from '../src/bridges/aider_install.js'
import { cmdInstall } from '../src/cli_install.js'

const ENV_KEYS = ['HOME', 'USERPROFILE'] as const
const saved: Record<string, string | undefined> = {}
let home = ''
let proj = ''

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aider-read-home-'))
  proj = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aider-read-proj-'))
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    process.env[key] = home
  }
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(proj, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('installAider names the read: line Aider needs', () => {
  it('project scope: names .aider.conf.yml and the CONVENTIONS.md line', () => {
    const result = installAider({ project: true, projectRoot: proj })
    const text = result.notices.join('\n')
    expect(text).toContain('read: CONVENTIONS.md')
    expect(text).toContain('.aider.conf.yml')
  })

  it('user scope: names the home config and the conventions path', () => {
    const result = installAider({ user: true })
    const text = result.notices.join('\n')
    expect(text).toContain('read: ')
    expect(text).toContain('.aider.conventions.md')
    expect(text).toContain('.aider.conf.yml')
  })

  it('says nothing extra when the config already names the file', () => {
    fs.writeFileSync(path.join(proj, '.aider.conf.yml'), 'model: sonnet\nread: [CONVENTIONS.md]\n')
    expect(installAider({ project: true, projectRoot: proj }).notices).toEqual([])
  })

  it('still says it when the config names only a different file', () => {
    fs.writeFileSync(path.join(proj, '.aider.conf.yml'), 'read: OTHER.md\n')
    expect(installAider({ project: true, projectRoot: proj }).notices.join('\n')).toContain('read: CONVENTIONS.md')
  })
})

describe('cmdInstall --aider prints the notice and no false claims', () => {
  it('prints the read: line and does not call the file one that holds absolute paths', async () => {
    const written: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(proj)
    await cmdInstall({ aider: true, project: true, index: false })
    cwd.mockRestore()
    const text = written.join('')
    expect(text).toContain('read: CONVENTIONS.md')
    expect(text).not.toContain('absolute paths')
  })
})
