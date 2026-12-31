import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ConfigModule from '../src/config.js'
import { loadConfig } from '../src/config.js'
import { foldDelivery } from '../src/fold_delivery.js'
import { normalizePath } from '../src/paths.js'

// Counts every config read the delivery makes, through the real loader; the values are unchanged.
vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>()
  return { ...actual, loadConfig: vi.fn(actual.loadConfig) }
})

describe('fold delivery reads the config once', () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockClear()
  })

  it('loads the config once for a prose delivery that folds a paragraph', () => {
    // HAND-DERIVED: a heading and one paragraph of about 1.2 KB, long enough to clear the 400-character planner minimum and the default 512-byte floor; the lengths are counted from the sentence text, not from the planner.
    const sentence = 'The opening sentence of this paragraph states its one point plainly for the reader.'
    const tail = ' It then restates that point at length, in more words than a scanning reader has any use for.'
    const lines = ['# Changes', `Lead ${sentence}${tail.repeat(12)}`]
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fold-once-'))
    try {
      const doc = path.join(dir, 'doc.md')
      fs.writeFileSync(doc, lines.join('\n'))
      const rows = lines.map((text, i) => ({ no: i + 1, text, raw: `${i + 1}\t${text}` }))
      const out = foldDelivery(rows, normalizePath(doc), 'doc.md')
      expect(out).not.toBeNull()
      expect(vi.mocked(loadConfig)).toHaveBeenCalledTimes(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
