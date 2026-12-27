import { describe, expect, it, vi } from 'vitest'

import { getCachedUpdateStatus, saveCachedUpdateStatus } from '../src/cli_upgrade.js'

// HAND-DERIVED: a prerelease build of 2.9.12 is what the running version reads as here; semver.org item 11 ranks it below the stable 2.9.12.
vi.mock('../src/version.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), VERSION: '2.9.12-rc.1' }))

describe('the update check on a prerelease build', () => {
  it('offers the stable release with the same numbers', () => {
    saveCachedUpdateStatus({ checkedAt: Date.now(), current: '2.9.12-rc.1', latest: '2.9.12', updateAvailable: false })
    expect(getCachedUpdateStatus()?.updateAvailable).toBe(true)
  })

  it('offers nothing when the latest is the same prerelease', () => {
    saveCachedUpdateStatus({ checkedAt: Date.now(), current: '2.9.12-rc.1', latest: '2.9.12-rc.1', updateAvailable: true })
    expect(getCachedUpdateStatus()?.updateAvailable).toBe(false)
  })
})
