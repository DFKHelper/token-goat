/** PsFilter must keep every process row of a listing it cannot read as a full user-column listing; real captures in tests/fixtures/ps_listing_captures.ts. */
import { describe, expect, it } from 'vitest'
import { PsFilter } from '../src/tool_filters/shell_file.js'
import {
  PS_CYGWIN_HEADERLESS_48,
  PS_LINUX_AUX,
  PS_LINUX_PID_COMM,
  PS_LINUX_TOP,
  PS_TASKLIST_SVCHOST,
  PS_TASKLIST_SVCHOST_NOHEADER,
} from './fixtures/ps_listing_captures.js'

const f = new PsFilter()

function run(stdout: string, argv: string[]): string[] {
  return f.compress(stdout, '', 0, argv).split('\n')
}

function nonBlank(text: string): string[] {
  return text.split('\n').filter(l => l.trim())
}

describe('PsFilter keeps every row it cannot judge as a system process', () => {
  it('keeps all 48 rows of a Cygwin listing with no header (cmd.exe is not a header)', () => {
    const out = run(PS_CYGWIN_HEADERLESS_48, ['ps', '-W'])
    for (const row of nonBlank(PS_CYGWIN_HEADERLESS_48)) expect(out).toContain(row)
    expect(out.join('\n')).not.toContain('[suppressed')
  })

  it('keeps all 20 svchost rows of a tasklist filtered to one image name', () => {
    const out = run(PS_TASKLIST_SVCHOST, ['tasklist', '/FI', 'IMAGENAME eq svchost.exe'])
    for (const row of nonBlank(PS_TASKLIST_SVCHOST)) expect(out).toContain(row)
    expect(out.join('\n')).not.toContain('[suppressed')
  })

  it('keeps all 20 svchost rows of a tasklist printed without its header', () => {
    const out = run(PS_TASKLIST_SVCHOST_NOHEADER, ['tasklist', '/NH', '/FI', 'IMAGENAME eq svchost.exe'])
    for (const row of nonBlank(PS_TASKLIST_SVCHOST_NOHEADER)) expect(out).toContain(row)
    expect(out.join('\n')).not.toContain('[suppressed')
  })

  it('keeps every row of a listing that prints only the id and the command (shells stay)', () => {
    const out = run(PS_LINUX_PID_COMM, ['ps', '-eo', 'pid,comm'])
    for (const row of nonBlank(PS_LINUX_PID_COMM)) expect(out).toContain(row)
    expect(out.join('\n')).not.toContain('[suppressed')
  })
})

describe('PsFilter still shortens a normal full listing', () => {
  it('ps aux drops idle system rows, keeps the header and the dev processes', () => {
    const out = run(PS_LINUX_AUX, ['ps', 'aux'])
    expect(out.length).toBeLessThan(nonBlank(PS_LINUX_AUX).length)
    expect(out[0]).toBe(PS_LINUX_AUX.split('\n')[0])
    expect(out.join('\n')).toMatch(/\[suppressed \d+ system processes\]/)
    for (const row of nonBlank(PS_LINUX_AUX).filter(l => /python/.test(l))) expect(out).toContain(row)
  })

  it('top -bn1 drops idle system rows after its summary block, keeps the column header', () => {
    const out = run(PS_LINUX_TOP, ['top', '-bn1'])
    expect(out.length).toBeLessThan(nonBlank(PS_LINUX_TOP).length)
    expect(out.join('\n')).toContain('PID USER')
    expect(out.join('\n')).toMatch(/\[suppressed \d+ system processes\]/)
    for (const row of nonBlank(PS_LINUX_TOP).filter(l => /python/.test(l))) expect(out).toContain(row)
  })
})
