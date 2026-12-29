/** A Pascal unit with a conditional routine header and an imported routine is indexed through the built CLI and each routine reads back with its own extent. */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runBundle, tgIsolatedEnv } from './helpers/bundle.js'

// HAND-DERIVED: a unit written from the Free Pascal rules that `{$IFDEF}`/`{$ELSE}` pick one arm and that `external` ends a declaration without a body; line numbers counted from the source below.
const SOURCE = [
  'unit U;',
  'interface',
  "function GetTick: Integer; cdecl; external 'c' name 'tick';",
  'implementation',
  'procedure Work;',
  'begin',
  '{$IFDEF A}',
  '  if A then begin',
  '{$ELSE}',
  '  if B then begin',
  '{$ENDIF}',
  '    Step;',
  '  end;',
  'end;',
  'procedure After;',
  'begin',
  '  Done;',
  'end;',
  'end.',
].join('\n')

const tempDirs = new Set<string>()

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  tempDirs.clear()
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.add(dir)
  return dir
}

describe('Pascal routines through the built bundle', () => {
  it('ends a routine at its own end and lists an imported routine as one line', () => {
    const repo = tempDir('tg-pascal-e2e-repo-')
    fs.writeFileSync(path.join(repo, 'u.pas'), SOURCE)
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    const dataBase = tempDir('tg-pascal-e2e-data-')
    const run = (args: string[]) => runBundle(args, { cwd: repo, env: tgIsolatedEnv(dataBase) })

    const indexed = run(['index', repo])
    expect(indexed.status, indexed.stderr).toBe(0)

    const work = run(['read', 'u.pas::Work'])
    expect(work.status, work.stderr).toBe(0)
    expect(work.stdout).toContain('if B then begin')
    expect(work.stdout).not.toContain('Done;')

    const after = run(['read', 'u.pas::After'])
    expect(after.status, after.stderr).toBe(0)
    expect(after.stdout).toContain('Done;')
    expect(after.stdout).not.toContain('Step;')

    const imported = run(['read', 'u.pas::GetTick'])
    expect(imported.status, imported.stderr).toBe(0)
    expect(imported.stdout).toContain("external 'c' name 'tick'")
    expect(imported.stdout).not.toContain('procedure Work')
  }, 90_000)
})
