/** A renamed import (`import { store as save }`) makes the local name `save` also record `store`; a member call `other.save()` names someone else's method and must not. Fixtures are HAND-DERIVED from the language rules: a member name is looked up on its receiver, never in the file's scope. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-alias-member-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function refNames(name: string, lines: string[]): Promise<string[]> {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return (await parseFile(file)).refs.map((r) => r.name)
}

describe('a renamed import and a member call of the same local name', () => {
  it('records the import for a bare call of the alias', async () => {
    const names = await refNames('a.ts', ["import { store as save } from './s'", 'export function run(): void {', '  save(1)', '}'])
    expect(names).toContain('store')
  })

  it('does not record the import for an unrelated receiver\'s method of that name', async () => {
    const names = await refNames('b.ts', ["import { store as save } from './s'", 'export function run(other: { save(): void }): void {', '  other.save()', '}'])
    expect(names).toContain('save')
    expect(names).not.toContain('store')
  })

  it('does not record the import for a Python attribute call of that name', async () => {
    const names = await refNames('c.py', ['from s import store as save', 'def run(other):', '    other.save()'])
    expect(names).not.toContain('store')
  })
})
