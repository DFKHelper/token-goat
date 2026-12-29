/** The callers note after an edit names absolute paths, in the call sites and in the suggested refs command, when the edited file lies outside the project of the hook's folder, so the command runs from where the shell is; inside that project the paths stay relative. Driven through the real pre-tool handler against a project indexed by the real parser. Fixtures are HAND-DERIVED: small TypeScript sources whose call sites are known from the text. Path spelling is the project's own normalizePath form on every platform, and the folders sit in the OS temp directory on Windows, macOS and Linux alike. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const { preWriteRewriteHandler } = await import('../src/hooks_write.js')
const { indexFileSync } = await import('../src/parser.js')
const { normalizePath } = await import('../src/paths.js')
const { invalidateConfigCache } = await import('../src/config.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')

let base = ''
let seq = 0

function put(root: string, rel: string, text: string): string {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  indexFileSync(normalizePath(full))
  return full
}

function projectDir(name: string): string {
  const dir = path.join(base, name)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'package.json'), '{}\n')
  return dir
}

function signature(name: string): string {
  return 'export function ' + name + '(amount: number): number {'
}

async function noteFor(file: string, name: string, cwd: string): Promise<string> {
  const event = makeHookEvent({
    eventName: 'pre_tool_use',
    toolName: 'Edit',
    toolInput: { file_path: file, old_string: signature(name), new_string: 'export function ' + name + '(amount: number, tax: number): number {', replace_all: false },
    raw: { cwd },
    sessionId: 'edit-callers-outside',
  })
  const out = await preWriteRewriteHandler(event)
  return out.hookType === 'context' ? out.context : ''
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-callers-out-')))
  clearModuleCaches()
  invalidateConfigCache()
})

afterEach(() => {
  invalidateConfigCache()
  clearModuleCaches()
  fs.rmSync(base, { recursive: true, force: true })
})

describe('edit callers note and the hook folder', () => {
  it('prints absolute paths, also in the refs command, for a file outside the hook folder project', async () => {
    const name = 'zzOut' + ++seq + 'x' + Math.random().toString(36).slice(2, 8)
    const elsewhere = projectDir('elsewhere')
    const shell = projectDir('shell')
    const lib = put(elsewhere, 'lib.ts', signature(name) + '\n  return amount * 2\n}\n')
    const use = put(elsewhere, 'use.ts', "import { " + name + " } from './lib'\nexport const total = " + name + '(3)\n')
    const text = await noteFor(lib, name, shell)
    expect(text).toContain(normalizePath(use) + ':2')
    expect(text).toContain('token-goat refs "' + normalizePath(lib) + '::' + name + '" --callers')
    expect(text).not.toContain('"lib.ts::')
  })

  it('keeps relative paths for a file inside the hook folder project', async () => {
    const name = 'zzIn' + ++seq + 'x' + Math.random().toString(36).slice(2, 8)
    const root = projectDir('inside')
    const lib = put(root, 'lib.ts', signature(name) + '\n  return amount * 2\n}\n')
    put(root, 'use.ts', "import { " + name + " } from './lib'\nexport const total = " + name + '(3)\n')
    const text = await noteFor(lib, name, root)
    expect(text).toContain('use.ts:2')
    expect(text).toContain('token-goat refs "lib.ts::' + name + '" --callers')
  })
})
