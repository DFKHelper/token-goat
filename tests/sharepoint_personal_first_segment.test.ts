/** `parseShareUrl` reads a link as a personal OneDrive one only when `personal` is the first path segment. Provenance: HAND-DERIVED. The URLs are written out here in the two shapes the resolver documents (a team-site path, and a `/personal/<user>/...` path, with and without the `/:x:/r/` sharing prefix); the expected fields are computed from those paths, not from the parser. */
import { describe, expect, it } from 'vitest'

import { parseShareUrl } from '../src/sharepoint_resolve.js'

describe('personal links are recognised by the first path segment only', () => {
  it('reads a team-site link with a folder called personal as a team link', () => {
    expect(parseShareUrl('https://contoso.sharepoint.com/sites/team/Shared%20Documents/personal/budget.xlsx')).toEqual({
      tenant: 'contoso',
      siteType: 'site',
      siteName: 'team',
      libraryPath: 'Shared Documents/personal/budget.xlsx',
    })
  })

  it('reads a team-site link whose library folder is personal and is followed by a user-like name', () => {
    const parsed = parseShareUrl('https://contoso.sharepoint.com/sites/team/personal/alice_contoso_com/notes.docx')
    expect(parsed.siteType).toBe('site')
    expect(parsed.siteName).toBe('team')
    expect(parsed.libraryPath).toBe('personal/alice_contoso_com/notes.docx')
  })

  it('still reads a real personal link', () => {
    expect(parseShareUrl('https://contoso-my.sharepoint.com/personal/alice_contoso_com/Documents/notes.docx')).toEqual({
      tenant: 'contoso',
      siteType: 'personal',
      siteName: 'alice_contoso_com',
      libraryPath: 'Documents/notes.docx',
    })
  })

  it('still reads a real personal link behind the /:x:/r/ sharing prefix', () => {
    expect(parseShareUrl('https://contoso-my.sharepoint.com/:x:/r/personal/alice_contoso_com/Documents/book.xlsx')).toEqual({
      tenant: 'contoso',
      siteType: 'personal',
      siteName: 'alice_contoso_com',
      libraryPath: 'Documents/book.xlsx',
    })
  })

  it('does not read a path that only has personal deeper in, outside any /sites/ segment, as a personal link', () => {
    expect(() => parseShareUrl('https://contoso.sharepoint.com/foo/personal/alice/x.docx')).toThrow(/could not find a \/sites\/ or \/personal\//)
  })
})
