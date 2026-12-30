/** `ask` passes --bare to claude only when an API key is set, because --bare never reads a subscription login. */
// Provenance: CAPTURE. `claude --help` (2.1.358) says of --bare: "Anthropic auth is strictly ANTHROPIC_API_KEY or apiKeyHelper via --settings (OAuth and keychain are never read)", and of --safe-mode: "Auth, model selection, built-in tools and plugins, and permissions work normally".
import { describe, expect, it } from 'vitest'

import { claudeAskArgs } from '../src/graph_commands.js'

describe('claudeAskArgs', () => {
  it('keeps --bare when an API key is set', () => {
    const args = claudeAskArgs({ ANTHROPIC_API_KEY: 'test-key-value' })
    expect(args).toContain('--bare')
    expect(args).not.toContain('--safe-mode')
    expect(args).toEqual(expect.arrayContaining(['--print', '--no-session-persistence']))
  })

  for (const [label, env] of [
    ['unset', {}],
    ['empty', { ANTHROPIC_API_KEY: '' }],
    ['blank', { ANTHROPIC_API_KEY: '  \t' }],
  ] as const) {
    it(`leaves --bare off and turns customizations off with --safe-mode when the key is ${label}`, () => {
      const args = claudeAskArgs(env)
      expect(args).not.toContain('--bare')
      expect(args).toContain('--safe-mode')
      expect(args).toEqual(expect.arrayContaining(['--print', '--no-session-persistence']))
    })
  }

  it('never puts the key in the argument list', () => {
    expect(claudeAskArgs({ ANTHROPIC_API_KEY: 'test-key-value' }).join(' ')).not.toContain('test-key-value')
  })
})
