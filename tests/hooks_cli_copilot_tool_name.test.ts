import { describe, expect, it } from 'vitest'
import { normalizePayload } from '../src/hooks_cli.js'

// FORMAT-DERIVED: camelCase toolName/toolArgs per src/bridges/copilot_cli.ts; not captured from a live run.
describe('normalizePayload tool name when only camelCase toolName is present', () => {
  it('leaves a Claude Code tool_name unchanged', () => {
    const out = normalizePayload({ tool_name: 'Read', tool_input: { file_path: 'a.ts' } }, 'claude')
    expect(out['tool_name']).toBe('Read')
  })

  it('maps a Copilot CLI camelCase toolName to its canonical name when tool_name is absent', () => {
    const out = normalizePayload({ toolName: 'view', toolArgs: { path: 'a.ts' } }, 'copilot_cli')
    expect(out['tool_name']).toBe('Read')
  })

  it('maps the camelCase toolName on the default harness the raw-stdin path uses', () => {
    expect(normalizePayload({ toolName: 'view' })['tool_name']).toBe('Read')
  })

  it('does not apply the Copilot mapping on a harness with its own tool-name vocabulary', () => {
    expect(normalizePayload({ toolName: 'view' }, 'codex')['tool_name']).toBeUndefined()
  })
})
