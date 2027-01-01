/** Importing the Hermes bridge computes no plugin text; a caller that asks for the text pays for it. */
import { describe, expect, it, vi } from 'vitest'
import type * as InjectionScan from '../src/injection_scan.js'

const { counts } = vi.hoisted(() => ({ counts: { confusables: 0, invisible: 0, tagged: 0 } }))

vi.mock('../src/injection_scan.js', async (importOriginal) => {
  const real = await importOriginal<typeof InjectionScan>()
  return {
    ...real,
    get CONFUSABLES() {
      counts.confusables += 1
      return real.CONFUSABLES
    },
    get INVISIBLE_CODE_POINTS() {
      counts.invisible += 1
      return real.INVISIBLE_CODE_POINTS
    },
    get UNTRUSTED_TOOL_TAG() {
      counts.tagged += 1
      return real.UNTRUSTED_TOOL_TAG
    },
  }
})

describe('hermes_plugin import', () => {
  it('computes no plugin text at import and computes it when a caller asks', async () => {
    const hermes = await import('../src/bridges/hermes_plugin.js')
    expect(counts).toEqual({ confusables: 0, invisible: 0, tagged: 0 })
    hermes.hermesPluginSourceUnpinned()
    expect(counts.confusables + counts.invisible + counts.tagged).toBeGreaterThan(0)
  })
})
