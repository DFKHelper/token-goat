/** npm's global install leaves `token-goat` in its bin folder as a link to dist/token-goat.mjs, and Node keeps the link path in process.argv[1]. Every lookup of a file beside the bundle (the native client, the hook client and library the shims load) searched the bin folder and found nothing. Fixture provenance: HAND-DERIVED, the layout of an npm global install on Linux and macOS (`<prefix>/bin/token-goat -> ../lib/node_modules/token-goat/dist/token-goat.mjs`), made with fs.symlinkSync. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SHIM_REQUIRES, SHIM_TRY_IN_PROCESS, SHIM_TRY_SERVER } from '../src/bridges/shim_common.js'
import { nativeHookBinary, packagedNativeBinary } from '../src/native_hook.js'
import { installEntryPath, resolveSymlinkChain, resolveSymlinkChain as chainFromProcessUtil } from '../src/process_util.js'
import { isResidentOfInstall } from '../src/resident_process.js'
import { clearModuleCaches } from '../src/reset.js'
import { atomicWriteText, hookCommandFor,hookExecPartsFor, hookPowershellCommand, resolveSymlinkChain as chainFromUtil } from '../src/util.js'
import { removeTree } from './helpers/remove_tree.js'

const TARGET = `${process.platform}-${process.arch}`
const NATIVE_TARGET = ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'].includes(TARGET)
const EXE = process.platform === 'win32' ? 'tg-hook.exe' : 'tg-hook'

let root: string
let target: string
let link: string
let skipReason: string | undefined
const realArgv = process.argv.slice()

beforeEach(() => {
  // The temp folder can itself be reached through a link (macOS /var to /private/var), and the code answers real paths, so the expected side starts from the real one.
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-entry-link-')))
  const dist = path.join(root, 'lib', 'node_modules', 'token-goat', 'dist')
  fs.mkdirSync(path.join(dist, 'native', TARGET), { recursive: true })
  target = path.join(dist, 'token-goat.mjs')
  fs.writeFileSync(target, '')
  fs.writeFileSync(path.join(dist, 'native', TARGET, EXE), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(path.join(dist, 'token-goat-hook-client.cjs'), "exports.relayViaServer = async () => 'server-reply'\n")
  fs.mkdirSync(path.join(root, 'bin'))
  link = path.join(root, 'bin', 'token-goat')
  skipReason = undefined
  try {
    fs.symlinkSync(path.join('..', 'lib', 'node_modules', 'token-goat', 'dist', 'token-goat.mjs'), link, 'file')
  } catch (err) {
    skipReason = `this machine refused a file symlink (${(err as NodeJS.ErrnoException).code ?? 'unknown'}); the row needs one`
  }
  vi.stubEnv('TOKEN_GOAT_NATIVE_HOOKS', '1')
  clearModuleCaches()
})

afterEach(() => {
  process.argv = realArgv.slice()
  vi.unstubAllEnvs()
  removeTree(root)
})

/** Runs a row that needs a real file link, saying why when the machine allows none. */
function withLink(ctx: { skip: (note?: string) => never }): void {
  if (skipReason !== undefined) ctx.skip(skipReason)
}

describe('installEntryPath follows the link npm leaves in its bin folder', () => {
  it('hands the link to the path resolution and returns what it answers', () => {
    const seen: string[] = []
    const got = installEntryPath('/prefix/bin/token-goat', (p) => { seen.push(p); return '/prefix/lib/node_modules/token-goat/dist/token-goat.mjs' }, () => true)
    expect(seen).toEqual(['/prefix/bin/token-goat'])
    expect(got).toBe('/prefix/lib/node_modules/token-goat/dist/token-goat.mjs')
  })

  it('gives the path as it was when the link cannot be followed, and nothing for no entry', () => {
    const loop = (): string => { throw Object.assign(new Error('ELOOP: too many levels of symbolic links'), { code: 'ELOOP' }) }
    const denied = (): string => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) }
    expect(installEntryPath('/prefix/bin/token-goat', loop)).toBe('/prefix/bin/token-goat')
    expect(installEntryPath('/prefix/bin/token-goat', denied)).toBe('/prefix/bin/token-goat')
    expect(installEntryPath('', loop)).toBeUndefined()
  })

  it('returns the bundle a real file link points at, and a plain path as it was', (ctx) => {
    withLink(ctx)
    process.argv[1] = link
    expect(installEntryPath()).toBe(target)
    process.argv[1] = target
    expect(installEntryPath()).toBe(target)
  })

  it('stays exported from util.ts, as the same function the new module owns', () => {
    expect(chainFromUtil).toBe(chainFromProcessUtil)
  })
})

describe('everything that locates our own files through process.argv[1] sees the bundle, not the link', () => {
  it('packagedNativeBinary finds the client shipped beside the bundle', (ctx) => {
    withLink(ctx)
    if (!NATIVE_TARGET) ctx.skip(`${TARGET} is not a native hook target, so no client ships for it`)
    process.argv[1] = link
    expect(packagedNativeBinary()).toBe(path.join(path.dirname(target), 'native', TARGET, EXE))
  })

  it('nativeHookBinary wires the native client on Linux', (ctx) => {
    withLink(ctx)
    if (process.platform !== 'linux' || !NATIVE_TARGET) ctx.skip('only Linux runs the packaged client in place; Windows copies it and macOS keeps the Node command')
    process.argv[1] = link
    expect(nativeHookBinary()).toBe(path.join(path.dirname(target), 'native', TARGET, EXE))
  })

  it('the hook command lines name the bundle', (ctx) => {
    withLink(ctx)
    process.argv[1] = link
    const shim = path.join(root, 'shim.cjs')
    expect(hookCommandFor(shim, 'pre_tool_use')).toContain(target)
    expect(hookCommandFor(shim, 'pre_tool_use')).not.toContain(link)
    expect(hookPowershellCommand(shim, 'pre_tool_use')).toContain(target)
    expect(hookExecPartsFor(shim, 'pre_tool_use').args).toEqual([shim, 'pre_tool_use', target])
  })
})

describe('a resident started through either spelling is ours', () => {
  it('matches the bundle by its link spelling and by its real one, both ways round', (ctx) => {
    withLink(ctx)
    const node = process.execPath
    expect(isResidentOfInstall(`${node} ${link} --worker-daemon --install-id x`, target, ['worker'])).toBe(true)
    expect(isResidentOfInstall(`${node} ${target} --worker-daemon --install-id x`, link, ['worker'])).toBe(true)
    expect(isResidentOfInstall(`${node} ${link} hook-server run`, target, ['hook-server'])).toBe(true)
    expect(isResidentOfInstall(`${node} ${path.join(root, 'bin', 'other')} --worker-daemon`, target, ['worker'])).toBe(false)
  })
})

describe('the shims follow the link when the file beside it is missing', () => {
  /** Runs the shim fragments in a real node process with `entry` as the baked entry path, counting the calls that follow a link. */
  function runShim(entry: string): { reply: unknown; follows: number } {
    const script = path.join(root, 'shim_row.cjs')
    const body = [
      SHIM_REQUIRES,
      'const fsMod = require("node:fs")',
      'let follows = 0',
      'for (const name of ["realpathSync", "lstatSync", "readlinkSync"]) {',
      '  const orig = fsMod[name]',
      '  fsMod[name] = function (p, ...rest) { if (p === process.argv[2]) { follows++ }; return orig.call(this, p, ...rest) }',
      '}',
      'let shimAbandoned = false',
      'let shimPendingConnect = false',
      'function shimBudgetLeft() { return 20000 }',
      SHIM_TRY_SERVER,
      SHIM_TRY_IN_PROCESS,
      'tryInProcess(process.argv[2], "stop", "{}", undefined).then((reply) => { process.stdout.write(JSON.stringify({ reply: reply === undefined ? null : reply, follows })) })',
    ].join('\n')
    fs.writeFileSync(script, body)
    const res = spawnSync(process.execPath, [script, entry], { encoding: 'utf8', timeout: 60_000, windowsHide: true })
    expect(res.status, res.stderr).toBe(0)
    return JSON.parse(res.stdout) as { reply: unknown; follows: number }
  }

  it('reaches the hook client through the link', (ctx) => {
    withLink(ctx)
    expect(runShim(link).reply).toBe('server-reply')
  })

  it('reaches the in-process hook library through the link when there is no hook client', (ctx) => {
    withLink(ctx)
    const dist = path.dirname(target)
    fs.rmSync(path.join(dist, 'token-goat-hook-client.cjs'))
    fs.writeFileSync(path.join(dist, 'token-goat-hook.mjs'), "export async function relayInProcess() { return 'lib-reply' }\n")
    expect(runShim(link).reply).toBe('lib-reply')
  })

  it('follows nothing when the file beside the entry is found at once', () => {
    const out = runShim(target)
    expect(out.reply).toBe('server-reply')
    expect(out.follows).toBe(0)
  })

  it('answers nothing, without an error, when neither the link nor its bundle has the file', (ctx) => {
    withLink(ctx)
    fs.rmSync(path.join(path.dirname(target), 'token-goat-hook-client.cjs'))
    expect(runShim(link).reply).toBeNull()
  })
})

// Provenance: HAND-DERIVED. The layout is npm's global prefix reached through a linked folder (`mybin -> opt/node/bin`); the expected paths are computed from the fixture, not from the code under test.
describe('a relative link inside a linked folder resolves against the real folder', () => {
  let nodeDir: string
  let mybin: string
  let linkedSkip: string | undefined

  beforeEach(() => {
    nodeDir = path.join(root, 'opt', 'node')
    const dist = path.join(nodeDir, 'lib', 'node_modules', 'token-goat', 'dist')
    fs.mkdirSync(dist, { recursive: true })
    fs.mkdirSync(path.join(nodeDir, 'bin'))
    fs.mkdirSync(path.join(nodeDir, 'data'))
    fs.writeFileSync(path.join(dist, 'token-goat.mjs'), '')
    mybin = path.join(root, 'mybin')
    linkedSkip = undefined
    try {
      fs.symlinkSync(path.join('..', 'lib', 'node_modules', 'token-goat', 'dist', 'token-goat.mjs'), path.join(nodeDir, 'bin', 'token-goat'), 'file')
      fs.symlinkSync(path.join('..', 'data', 'missing.json'), path.join(nodeDir, 'bin', 'dangle'), 'file')
      fs.symlinkSync(path.join('..', 'data', 'cfg.json'), path.join(nodeDir, 'bin', 'cfg'), 'file')
      fs.symlinkSync(path.join(nodeDir, 'bin'), mybin, 'junction')
    } catch (err) {
      linkedSkip = `this machine refused a link (${(err as NodeJS.ErrnoException).code ?? 'unknown'}); the row needs them`
    }
  })

  it('gives the real bundle for an entry reached through the linked folder', (ctx) => {
    if (linkedSkip !== undefined) ctx.skip(linkedSkip)
    const bundle = fs.realpathSync(path.join(nodeDir, 'lib', 'node_modules', 'token-goat', 'dist', 'token-goat.mjs'))
    expect(fs.realpathSync(path.join(mybin, 'token-goat'))).toBe(bundle)
    expect(installEntryPath(path.join(mybin, 'token-goat'))).toBe(bundle)
  })

  it('writes through such a link into the real target and leaves the link in place', (ctx) => {
    if (linkedSkip !== undefined) ctx.skip(linkedSkip)
    atomicWriteText(path.join(mybin, 'cfg'), 'hello')
    expect(fs.readFileSync(path.join(nodeDir, 'data', 'cfg.json'), 'utf8')).toBe('hello')
    expect(fs.lstatSync(path.join(nodeDir, 'bin', 'cfg')).isSymbolicLink()).toBe(true)
    expect(fs.existsSync(path.join(root, 'data', 'cfg.json'))).toBe(false)
  })

  it('still gives a dangling link its missing target, and installEntryPath keeps the entry as written', (ctx) => {
    if (linkedSkip !== undefined) ctx.skip(linkedSkip)
    const missing = path.join(fs.realpathSync(nodeDir), 'data', 'missing.json')
    expect(resolveSymlinkChain(path.join(mybin, 'dangle'))).toBe(missing)
    expect(installEntryPath(path.join(mybin, 'dangle'))).toBe(path.join(mybin, 'dangle'))
  })

  it('leaves a plain path byte-identical', () => {
    const plain = path.join(root, 'no', 'such', 'file.mjs')
    expect(resolveSymlinkChain(plain)).toBe(plain)
  })
})
