/** A heading or class name that holds a comma or `::` is opened whole by `read`, `section` and `brief`, a comma list of plain names still gives each body, and `read FILE "A::B"` names the part instead of printing the file. Provenance: HAND-DERIVED. The names are the shapes the P50 bugcheck reported (a heading `Founding principle: save turns, context and tokens` printed by a suggestion, a Ruby class `Api::V1::UsersController` from its names.rb fixture); the bodies carry marker words computed from the literals below, not from the code under test. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { registerInspectCommands } from '../src/cli_cmd_inspect.js'
import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runBrief } from '../src/read_brief.js'
import { runRead } from '../src/read_commands.js'
import { runSection } from '../src/read_section.js'
import { captureStdout } from './helpers/capture-stdout.js'

const MD = [
  '# Notes',
  '',
  '## Founding principle: save turns, context and tokens',
  '',
  'BODY-FOUNDING-MARKER',
  '',
  '## Plain one',
  '',
  'BODY-ONE-MARKER',
  '',
  '## Plain two',
  '',
  'BODY-TWO-MARKER',
  '',
].join('\n')

const RB = [
  'class Api::V1::UsersController < ApplicationController',
  '  def index',
  '    render json: BODY_INDEX_MARKER',
  '  end',
  'end',
  '',
  'puts AFTER_CLASS_MARKER',
  '',
].join('\n')

let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-comma-colons-')))
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  for (const [name, text] of [['notes.md', MD], ['names.rb', RB]] as const) {
    const file = path.join(root, name)
    fs.writeFileSync(file, text)
    indexFileSync(normalizePath(file), globalDbPath())
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const HEADING = 'Founding principle: save turns, context and tokens'

describe('a heading that holds a comma', () => {
  it('read prints its body', () => {
    const r = runRead({ spec: `notes.md::${HEADING}`, projectRoot: root })
    expect(r.text).toContain('BODY-FOUNDING-MARKER')
    expect(r.code).toBe(0)
  })

  it('section prints its body', () => {
    const r = runSection({ spec: `notes.md::${HEADING}`, projectRoot: root })
    expect(r.text).toContain('BODY-FOUNDING-MARKER')
    expect(r.code).toBe(0)
  })

  it('brief opens it', () => {
    let code = -1
    const out = captureStdout(() => {
      code = runBrief({ spec: `notes.md::${HEADING}`, projectRoot: root })
    })
    expect(out).toContain('BODY-FOUNDING-MARKER')
    expect(code).toBe(0)
  })
})

describe('a name that holds two colons', () => {
  it('read prints the class body', () => {
    const r = runRead({ spec: 'names.rb::Api::V1::UsersController', projectRoot: root })
    expect(r.text).toContain('BODY_INDEX_MARKER')
    expect(r.code).toBe(0)
  })

  it('section reports it as a miss, not as a missing file', () => {
    const r = runSection({ spec: 'names.rb::Api::V1::UsersController', projectRoot: root })
    expect(r.text).toContain('Section "Api::V1::UsersController" not found')
    // The one place the joined spelling may appear is the whole read command that serves the symbol; a file cut at the wrong colons would leave `names.rb::Api` on its own.
    expect(r.text).not.toMatch(/names\.rb::Api(?!::V1::UsersController")/)
  })
})

describe('the command a miss prints', () => {
  async function runCli(args: string[]): Promise<{ out: string; code: number | undefined }> {
    const program = new Command()
    program.exitOverride()
    const guard = ((fn: (...a: unknown[]) => unknown) => async (...a: unknown[]) => {
      await fn(...a)
    }) as never
    registerInspectCommands(program, guard, {} as never)
    const before = process.exitCode
    process.exitCode = undefined
    try {
      const out = captureStdout(() => {
        void program.parseAsync(['node', 'token-goat', ...args])
      })
      await new Promise((resolve) => setImmediate(resolve))
      return { out, code: process.exitCode as number | undefined }
    } finally {
      process.exitCode = before
    }
  }

  it('read FILE "A::B::C" opens the class instead of printing the file', async () => {
    const r = await runCli(['read', path.join(root, 'names.rb'), 'Api::V1::UsersController'])
    expect(r.out).toContain('BODY_INDEX_MARKER')
    expect(r.out).not.toContain('AFTER_CLASS_MARKER')
    expect([undefined, 0]).toContain(r.code)
  })

  it('read FILE "heading, with a comma" opens the heading', async () => {
    const r = await runCli(['read', path.join(root, 'notes.md'), HEADING])
    expect(r.out).toContain('BODY-FOUNDING-MARKER')
    expect([undefined, 0]).toContain(r.code)
  })
})

describe('plain names joined by a comma', () => {
  it('read still gives both bodies', () => {
    const r = runRead({ spec: 'notes.md::Plain one,Plain two', projectRoot: root })
    expect(r.text).toContain('BODY-ONE-MARKER')
    expect(r.text).toContain('BODY-TWO-MARKER')
    expect(r.code).toBe(0)
  })

  it('section still gives both bodies', () => {
    const r = runSection({ spec: 'notes.md::Plain one,Plain two', projectRoot: root })
    expect(r.text).toContain('BODY-ONE-MARKER')
    expect(r.text).toContain('BODY-TWO-MARKER')
    expect(r.code).toBe(0)
  })
})
