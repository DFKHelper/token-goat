/** A team-site link resolves to the site's own synced folder before a personal file of the same name, says so when only the name matched, and refuses a link with no file part. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { parseShareUrl, resolveLocalPath } from '../src/sharepoint_resolve.js'

// PROVENANCE: HAND-DERIVED. The folder names follow the layout the existing tests in sharepoint_resolve.test.ts use ("Shared Documents" syncs as "Documents"; a multi-site root holds one "<tenant> - <site>" folder per site); the URL is made up.
let root: string

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sp-site-first-'))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function touch(...parts: string[]): string {
  const file = path.join(...parts)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '')
  return file
}

const URL_HR = 'https://contoso.sharepoint.com/sites/HR/Shared%20Documents/Budget.xlsx'

describe('resolveLocalPath prefers the site folder', () => {
  it('returns the site folder file, not the personal file of the same name', () => {
    const base = path.join(root, 'both')
    touch(base, 'Documents', 'Budget.xlsx')
    const site = touch(base, 'Contoso - HR', 'Documents', 'Budget.xlsx')
    const result = resolveLocalPath(parseShareUrl(URL_HR), { OneDriveCommercial: base }, root)
    expect(result.resolvedPath).toBe(site)
    expect(result.nameOnlyMatch).toBe(false)
  })

  it('flags a file found only outside any site folder as a name-only match', () => {
    const base = path.join(root, 'personal-only')
    const personal = touch(base, 'Documents', 'Budget.xlsx')
    const result = resolveLocalPath(parseShareUrl(URL_HR), { OneDriveCommercial: base }, root)
    expect(result.resolvedPath).toBe(personal)
    expect(result.nameOnlyMatch).toBe(true)
  })

  it('does not flag a root that is itself the site folder', () => {
    const base = path.join(root, 'Contoso - HR')
    const file = touch(base, 'Documents', 'Budget.xlsx')
    const result = resolveLocalPath(parseShareUrl(URL_HR), { OneDriveCommercial: base }, root)
    expect(result.resolvedPath).toBe(file)
    expect(result.nameOnlyMatch).toBe(false)
  })
})

describe('resolveLocalPath on a link with no file part', () => {
  it('throws instead of returning the sync root', () => {
    const base = path.join(root, 'bare')
    fs.mkdirSync(base, { recursive: true })
    const parsed = parseShareUrl('https://contoso.sharepoint.com/sites/HR')
    expect(() => resolveLocalPath(parsed, { OneDriveCommercial: base }, root)).toThrow(/no file or folder/)
  })
})
