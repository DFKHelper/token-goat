// Copilot CLI sends the folder of a grep or glob as `paths`, a string or a list. Provenance: the argument name `paths` (6 strings, 2 lists in 12 logged searches) comes from a read of this machine's Copilot CLI session logs in the P29 review (HAND-DERIVED: no fixture under tests/fixtures/copilot_cli_1_0_88 holds a grep or glob with `paths`, so a capture is still owed); the response is a plain string of lines, as in tests/hooks_glob.test.ts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { postGlobHandler, preGlobDedupHandler, preGlobHandler } from '../src/hooks_glob.js'
import { postGrepHandler, preGrepDedupHandler } from '../src/hooks_grep.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const lines = Array.from({ length: 40 }, (_, i) => `src/file${i}.ts:1:TODO`).join('\n')

function ev(tool: 'Grep' | 'Glob', phase: 'pre_tool_use' | 'post_tool_use', toolInput: Record<string, unknown>) {
  return makeHookEvent({ eventName: phase, toolName: tool, toolInput, sessionId: 'plural-folder', ...(phase === 'post_tool_use' ? { raw: { tool_response: lines } } : {}) })
}

beforeEach(() => clearModuleCaches())
afterEach(() => clearModuleCaches())

describe('a search that names its folder as `paths`', () => {
  it('grep: the same pattern in another folder is not called identical', () => {
    postGrepHandler(ev('Grep', 'post_tool_use', { pattern: 'TODO', paths: 'src' }))
    expect(preGrepDedupHandler(ev('Grep', 'pre_tool_use', { pattern: 'TODO', paths: 'tests' })).hookType).toBe('pass')
  })

  it('grep: the same pattern in the same folder is still caught', () => {
    postGrepHandler(ev('Grep', 'post_tool_use', { pattern: 'TODO', paths: ['src', 'lib'] }))
    expect(preGrepDedupHandler(ev('Grep', 'pre_tool_use', { pattern: 'TODO', paths: ['src', 'lib'] })).hookType).not.toBe('pass')
  })

  it('glob: another list of folders is not called identical, the same list still is', () => {
    postGlobHandler(ev('Glob', 'post_tool_use', { pattern: '*.ts', paths: ['src', 'lib'] }))
    expect(preGlobDedupHandler(ev('Glob', 'pre_tool_use', { pattern: '*.ts', paths: ['tests', 'docs'] })).hookType).toBe('pass')
    expect(preGlobDedupHandler(ev('Glob', 'pre_tool_use', { pattern: '*.ts', paths: ['src', 'lib'] })).hookType).not.toBe('pass')
  })

  it('glob: a list of two folders is a named folder, so a broad pattern gets no whole-tree warning', () => {
    expect(JSON.stringify(preGlobHandler(ev('Glob', 'pre_tool_use', { pattern: '**/*', paths: ['/project/src', '/project/lib'] })))).not.toContain('Broad recursive')
  })

  it('glob: a list holding only the project root or a dot is still a whole-tree search', () => {
    expect(JSON.stringify(preGlobHandler(ev('Glob', 'pre_tool_use', { pattern: '**/*', paths: ['.', './'] })))).toContain('Broad recursive')
    expect(JSON.stringify(preGlobHandler(ev('Glob', 'pre_tool_use', { pattern: '**/*', paths: ['.', '/project/lib'] })))).not.toContain('Broad recursive')
  })

  it('glob: a broad pattern with no folder at all still gets the whole-tree warning', () => {
    expect(JSON.stringify(preGlobHandler(ev('Glob', 'pre_tool_use', { pattern: '**/*' })))).toContain('Broad recursive')
  })
})
