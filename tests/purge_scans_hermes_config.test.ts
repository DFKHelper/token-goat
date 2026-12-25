/** The reference scan behind uninstall and purge must read Hermes's config.yaml, the file the Hermes installer registers its hook entries in. Without it a hook target that Hermes still names is not seen as referenced, so the deletion gate would allow removing a shim Hermes still runs. PROVENANCE: HAND-DERIVED. The config path is the one hermesConfigPath returns for a HERMES_HOME this test sets; the file body is a placeholder line that names no target, so the test asserts only which configs the scan reads. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { hermesConfigPath } from '../src/bridges/hermes_install.js'
import { scanReferences } from '../src/purge.js'

let root: string
let savedHermesHome: string | undefined

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-purge-hermes-')))
  savedHermesHome = process.env['HERMES_HOME']
  process.env['HERMES_HOME'] = path.join(root, 'hermes')
  fs.mkdirSync(path.join(root, 'hermes'), { recursive: true })
  fs.writeFileSync(path.join(root, 'hermes', 'config.yaml'), 'hooks: {}\n')
})

afterEach(() => {
  if (savedHermesHome === undefined) delete process.env['HERMES_HOME']
  else process.env['HERMES_HOME'] = savedHermesHome
  fs.rmSync(root, { recursive: true, force: true })
})

describe('reference scan reads the Hermes config', () => {
  it('includes the Hermes config.yaml among the configs it reads', () => {
    const scan = scanReferences({ cwd: root })
    expect(scan.configs.map((c) => c.path)).toContain(path.resolve(hermesConfigPath()))
  })
})
