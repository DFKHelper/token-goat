import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildNeovimLuaModule, installNeovim, neovimProjectConfigPath, neovimUserConfigPath, uninstallNeovim } from '../src/bridges/neovim_install.js'

// FORMAT-DERIVED: Neovim runs `plugin/*.lua` under a runtimepath entry (`:help load-plugins`, https://neovim.io/doc/user/starting.html#load-plugins); a project's `.nvim/` folder is not on the runtimepath, so a file there is never loaded.
describe('Neovim install goes where Neovim loads the plugin', () => {
  const saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
  let home: string
  let project: string

  beforeEach(() => {
    home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nvim-scope-')))
    project = path.join(home, 'work')
    fs.mkdirSync(path.join(project, '.nvim'), { recursive: true })
    process.env['HOME'] = home
    process.env['USERPROFILE'] = home
  })

  afterEach(() => {
    for (const key of Object.keys(saved) as Array<keyof typeof saved>) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('the project flag installs to the user scope and writes nothing into the project', () => {
    const result = installNeovim({ project: true, projectRoot: project })
    expect(result.scope).toBe('user')
    expect(result.configPath).toBe(neovimUserConfigPath())
    expect(fs.existsSync(neovimUserConfigPath())).toBe(true)
    expect(fs.existsSync(neovimProjectConfigPath(project))).toBe(false)
    expect(result.note ?? '').toContain('user')
  })

  it('a project holding a .nvim folder still installs to the user scope without the flag', () => {
    expect(installNeovim({ projectRoot: project }).scope).toBe('user')
    expect(fs.existsSync(neovimProjectConfigPath(project))).toBe(false)
  })

  it('uninstall removes a project file an older version wrote, and the user file too', () => {
    installNeovim({ projectRoot: project })
    const legacy = neovimProjectConfigPath(project)
    fs.writeFileSync(legacy, `${buildNeovimLuaModule()}\n`)
    expect(uninstallNeovim({ projectRoot: project })).toBe(true)
    expect(fs.existsSync(legacy)).toBe(false)
    expect(fs.existsSync(neovimUserConfigPath())).toBe(false)
  })

  it('a project-scope uninstall removes the older project file and keeps the user file', () => {
    installNeovim({ projectRoot: project })
    const legacy = neovimProjectConfigPath(project)
    fs.writeFileSync(legacy, `${buildNeovimLuaModule()}\n`)
    const userBytes = fs.readFileSync(neovimUserConfigPath())
    expect(uninstallNeovim({ project: true, projectRoot: project })).toBe(true)
    expect(fs.existsSync(legacy)).toBe(false)
    expect(fs.readFileSync(neovimUserConfigPath()).equals(userBytes)).toBe(true)
  })

  it('uninstall leaves a project file that is not token-goat is own', () => {
    const legacy = neovimProjectConfigPath(project)
    fs.writeFileSync(legacy, '-- mine\n')
    expect(uninstallNeovim({ projectRoot: project })).toBe(false)
    expect(fs.readFileSync(legacy, 'utf8')).toBe('-- mine\n')
  })
})

// HAND-DERIVED: with `vim.fn.system` a nonzero exit or a stderr line (the stale-file note) joins the JSON and `json_decode` throws; `vim.system(cmd, { text = true }):wait()` returns stdout and stderr as separate fields (`:help vim.system()`).
describe('the generated Lua reads stdout alone, inside pcall', () => {
  const lua = buildNeovimLuaModule()

  it('runs search through vim.system with text mode and decodes stdout only', () => {
    expect(lua).toContain('vim.system(')
    expect(lua).toContain('text = true')
    expect(lua).toContain('.stdout')
    expect(lua).not.toContain('vim.fn.json_decode')
  })

  it('wraps the decode in pcall and shows a short message when it fails', () => {
    expect(lua).toContain('pcall(')
    expect(lua).toMatch(/vim\.notify\("token-goat search failed"/)
  })
})
