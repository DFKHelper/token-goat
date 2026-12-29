import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cmdTrace } from '../src/text_trace.js'

// Provenance: FORMAT-DERIVED. The traceback line shape is CPython's `  File "<path>", line N, in <fn>` (https://docs.python.org/3/library/traceback.html); the paths are made here.
describe('trace keeps a frame typed through a link to the folder it runs in', () => {
  let holder: string
  let origCwd: string
  beforeEach(() => {
    origCwd = process.cwd()
    holder = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-trace-link-')))
  })
  afterEach(() => {
    process.chdir(origCwd)
    rmSync(holder, { recursive: true, force: true })
  })

  it('counts the frame as project code when cwd is the real path and the frame uses the link', () => {
    const real = join(holder, 'real')
    mkdirSync(real)
    writeFileSync(join(real, 'm.py'), 'def f():\n    return 1\n')
    const link = join(holder, 'link')
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
    const tb = join(holder, 'tb.txt')
    const frame = join(link, 'm.py')
    writeFileSync(tb, ['Traceback (most recent call last):', `  File "${frame}", line 2, in f`, '    return 1', 'ValueError: x', ''].join('\n'))
    process.chdir(real)
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    let out: string
    try {
      cmdTrace(tb, {})
      out = spy.mock.calls.map((c) => String(c[0])).join('')
    } finally {
      spy.mockRestore()
      rmSync(link, { force: true })
    }
    expect(out).toContain(`File "${frame}", line 2, in f`)
  })
})
