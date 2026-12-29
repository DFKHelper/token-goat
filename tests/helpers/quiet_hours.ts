import * as fs from 'node:fs'

import { vi } from 'vitest'

import { configPath } from '../../src/constants.js'
import { defaultConfig, invalidateConfigCache, saveConfig } from '../../src/config.js'

const pad = (n: number): string => String(n).padStart(2, '0')

/** Pin the local clock (Date only, so timers and I/O keep running) and write a quiet-hours window that either holds that instant or does not. */
export function pinClockAndWindow(at: Date, where: 'inside' | 'outside'): void {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at)
  const h = at.getHours()
  const spec = where === 'inside' ? `${pad(h)}:00-${pad((h + 2) % 24)}:00` : `${pad((h + 3) % 24)}:00-${pad((h + 5) % 24)}:00`
  const cfg = defaultConfig()
  cfg.hints.quiet_hours = spec
  saveConfig(cfg)
  invalidateConfigCache()
}

/** Undo pinClockAndWindow: the real clock back and no config file left in the isolated data directory. */
export function releaseClockAndWindow(): void {
  vi.useRealTimers()
  fs.rmSync(configPath(), { force: true })
  invalidateConfigCache()
}
