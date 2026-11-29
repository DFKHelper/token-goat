/** scripts/check-repo-description.mjs compares the GitHub description's figures with README.md and src/ocr_languages.ts. The figures below are chosen by hand, not read from the repo, so the test does not depend on the live counts. */
import { describe, expect, it } from 'vitest'

import { findMismatches } from '../scripts/check-repo-description.mjs'

describe('findMismatches', () => {
  it('reports nothing when the description states the README and shipped figures', () => {
    expect(findMismatches({ readmeFilters: 300, descriptionFilters: 300, descriptionOcr: 12, shippedOcr: 12 })).toEqual([])
  })

  it('names both numbers when the description states a wrong filter count', () => {
    expect(findMismatches({ readmeFilters: 300, descriptionFilters: 250, descriptionOcr: 12, shippedOcr: 12 })).toEqual([
      'the description states 250+ filter & interception rules; README.md states 300+',
    ])
  })

  it('reports a description that states no filter count at all', () => {
    expect(findMismatches({ readmeFilters: 300, descriptionOcr: 12, shippedOcr: 12 })).toEqual([
      'the description states no "NNN+ filter & interception rules" figure; README.md states 300+',
    ])
  })
})
