import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { detectHarness, getHarnessName, hasClaudeCodeEnvSignal, setRelaySeededSessionId } from '../../src/bridges/registry.js'
import { clearModuleCaches } from '../../src/reset.js'
import { HARNESS_DETECTION_ENV_KEYS } from '../helpers/harness-env.js'

// Every env var any branch of detectHarness() reads, across both spellings codex/opencode ever used (CODEX_SESSION_ID vs CODEX_SESSION, OPENCODE_SESSION_ID vs OPENCODE_SESSION) plus the harness-override escape hatch. The four beyond the shared detection set are ones this file's own "ollama launch claude" test sets; detectHarness() never reads them, so they belong here rather than in the shared list.
const ENV_KEYS = [
  ...HARNESS_DETECTION_ENV_KEYS,
  'ANTHROPIC_BASE_URL',
  'OLLAMA_HOST',
  'OLLAMA_MODEL',
  'OLLAMA_KEEP_ALIVE',
] as const

describe('harness detection', () => {
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
    clearModuleCaches()
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    clearModuleCaches()
  })

  describe('detectHarness', () => {
    it('returns claudecode when CLAUDE_CODE_VERSION is set', () => {
      process.env['CLAUDE_CODE_VERSION'] = '1.2.3'
      expect(detectHarness()).toBe('claudecode')
    })

    it('returns claudecode when TERM_PROGRAM is claude-code', () => {
      process.env['TERM_PROGRAM'] = 'claude-code'
      expect(detectHarness()).toBe('claudecode')
    })

    it('returns claudecode when CLAUDE_CODE_SESSION_ID is set', () => {
      process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-abc'
      expect(detectHarness()).toBe('claudecode')
    })

    it('returns claudecode when ANTHROPIC_API_KEY is set', () => {
      process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
      expect(detectHarness()).toBe('claudecode')
    })

    it('returns codex when CODEX_SESSION_ID is set', () => {
      process.env['CODEX_SESSION_ID'] = 'abc'
      expect(detectHarness()).toBe('codex')
    })

    it('returns codex when CODEX_SESSION is set', () => {
      process.env['CODEX_SESSION'] = 'abc'
      expect(detectHarness()).toBe('codex')
    })

    it('returns opencode when OPENCODE_SESSION_ID is set', () => {
      process.env['OPENCODE_SESSION_ID'] = 'xyz'
      expect(detectHarness()).toBe('opencode')
    })

    // CAPTURE: opencode-ai 1.18.16's opencode.exe, CLI middleware `process.env.AGENT="1",process.env.OPENCODE="1",process.env.OPENCODE_PID=String(process.pid)`; the binary holds no OPENCODE_SESSION string at all.
    it('returns opencode inside the opencode process, and under it, by the OPENCODE_PID opencode sets', () => {
      process.env['OPENCODE'] = '1'
      process.env['OPENCODE_PID'] = String(process.pid)
      try {
        expect(detectHarness()).toBe('opencode')
        process.env['OPENCODE_PID'] = String(process.ppid)
        expect(detectHarness()).toBe('opencode')
        // Inherited by a different tool run from an opencode shell, whose own hooks are not opencode's.
        process.env['OPENCODE_PID'] = String(process.pid + process.ppid + 1)
        expect(detectHarness()).toBe('generic')
      } finally {
        delete process.env['OPENCODE']
      }
    })

    it('returns opencode when OPENCODE_SESSION is set', () => {
      process.env['OPENCODE_SESSION'] = 'xyz'
      expect(detectHarness()).toBe('opencode')
    })

    // A long-lived host keeps relay's seed in its environment between hook calls; only a value the harness set itself is evidence of Claude Code.
    it('does not take a CLAUDE_CODE_SESSION_ID relay seeded for Claude Code, but still takes one the harness set', () => {
      process.env['OPENCODE_SESSION_ID'] = 'xyz'
      process.env['CLAUDE_CODE_SESSION_ID'] = 'seeded-by-relay'
      setRelaySeededSessionId('seeded-by-relay')
      try {
        expect(detectHarness()).toBe('opencode')
        process.env['CLAUDE_CODE_SESSION_ID'] = 'set-by-harness'
        expect(detectHarness()).toBe('claudecode')
      } finally {
        setRelaySeededSessionId(undefined)
      }
    })

    it('returns openclaw when OPENCLAW_SESSION_ID is set', () => {
      process.env['OPENCLAW_SESSION_ID'] = 'oc-1'
      expect(detectHarness()).toBe('openclaw')
    })

    // Provenance: FORMAT-DERIVED from src/copilot_waste.ts, which reads COPILOT_AGENT_SESSION_ID as the Copilot CLI session id; the key-and-signal combinations are HAND-DERIVED from the case text.
    describe('COPILOT_AGENT_SESSION_ID', () => {
      it.each(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'])('is copilot_cli beside %s', (key) => {
        process.env['COPILOT_AGENT_SESSION_ID'] = 'cp-1'
        process.env[key] = 'sk-test'
        expect(detectHarness()).toBe('copilot_cli')
      })

      it('is copilot_cli alone', () => {
        process.env['COPILOT_AGENT_SESSION_ID'] = 'cp-1'
        expect(detectHarness()).toBe('copilot_cli')
      })

      it('stays claudecode beside a Claude Code session signal', () => {
        process.env['COPILOT_AGENT_SESSION_ID'] = 'cp-1'
        process.env['CLAUDE_CODE_SESSION_ID'] = 'cc-1'
        expect(detectHarness()).toBe('claudecode')
      })

      // A shell started inside Copilot CLI that then starts the inner host: the inner host's own variable wins. HAND-DERIVED from the case text; the variable names are the ones the branches above read.
      it('stays claudecode beside the other Claude Code signals', () => {
        for (const [key, value] of [['TERM_PROGRAM', 'claude-code'], ['CLAUDE_CODE_VERSION', '2.0.0']] as const) {
          delete process.env['TERM_PROGRAM']
          delete process.env['CLAUDE_CODE_VERSION']
          process.env['COPILOT_AGENT_SESSION_ID'] = 'cp-1'
          process.env[key] = value
          expect(detectHarness(), key).toBe('claudecode')
        }
      })

      it('stays codex beside either Codex session variable', () => {
        process.env['COPILOT_AGENT_SESSION_ID'] = 'cp-1'
        process.env['CODEX_SESSION_ID'] = 'cx-1'
        expect(detectHarness()).toBe('codex')
        delete process.env['CODEX_SESSION_ID']
        process.env['CODEX_SESSION'] = 'cx-1'
        expect(detectHarness()).toBe('codex')
      })

      it('counts an empty value as absent', () => {
        process.env['COPILOT_AGENT_SESSION_ID'] = ''
        process.env['OPENAI_API_KEY'] = 'sk-test'
        expect(detectHarness()).toBe('codex')
        process.env['COPILOT_AGENT_SESSION_ID'] = '  '
        expect(detectHarness()).toBe('codex')
      })
    })

    it('returns grok when GROK_SESSION_ID is set', () => {
      // Confirmed empirically (2026-07-09): grok 0.2.93 sets GROK_SESSION_ID on every hook subprocess it spawns (see registry.ts for the live capture this was verified against).
      process.env['GROK_SESSION_ID'] = 'g-1'
      expect(detectHarness()).toBe('grok')
    })

    it('returns hermes when HERMES_SESSION_ID is set', () => {
      process.env['HERMES_SESSION_ID'] = 'h-1'
      expect(detectHarness()).toBe('hermes')
    })

    it('returns hermes when HERMES_HOME is set', () => {
      process.env['HERMES_HOME'] = '/home/hermes'
      expect(detectHarness()).toBe('hermes')
    })

    it('returns codex when OPENAI_API_KEY is set without ANTHROPIC_API_KEY', () => {
      process.env['OPENAI_API_KEY'] = 'sk-openai-test'
      expect(detectHarness()).toBe('codex')
    })

    it('does not fall back to codex on OPENAI_API_KEY when ANTHROPIC_API_KEY is also set', () => {
      process.env['OPENAI_API_KEY'] = 'sk-openai-test'
      process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
      expect(detectHarness()).toBe('claudecode')
    })

    it('returns gemini when GEMINI_API_KEY is set without ANTHROPIC_API_KEY', () => {
      process.env['GEMINI_API_KEY'] = 'gk-test'
      expect(detectHarness()).toBe('gemini')
    })

    it('returns gemini when GOOGLE_API_KEY is set without ANTHROPIC_API_KEY', () => {
      process.env['GOOGLE_API_KEY'] = 'gk-test'
      expect(detectHarness()).toBe('gemini')
    })

    it('does not fall back to gemini on GEMINI_API_KEY when ANTHROPIC_API_KEY is also set', () => {
      process.env['GEMINI_API_KEY'] = 'gk-test'
      process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
      expect(detectHarness()).toBe('claudecode')
    })

    it('returns generic as fallback', () => {
      expect(detectHarness()).toBe('generic')
    })

    it('returns claudecode for an ollama launch claude session (ANTHROPIC_BASE_URL pointed at localhost:11434, no ANTHROPIC_API_KEY)', () => {
      process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-ollama'
      process.env['ANTHROPIC_BASE_URL'] = 'http://localhost:11434'
      expect(detectHarness()).toBe('claudecode')
    })

    it('ignores ambient OLLAMA_* env vars when detecting the harness', () => {
      process.env['OLLAMA_HOST'] = '127.0.0.1:11434'
      process.env['OLLAMA_MODEL'] = 'qwen2.5-coder:14b'
      process.env['OLLAMA_KEEP_ALIVE'] = '30m'
      expect(detectHarness()).toBe('generic')
    })

    it('prefers claudecode over codex when both signals are present', () => {
      process.env['CLAUDE_CODE_VERSION'] = '1.0'
      process.env['CODEX_SESSION_ID'] = 'abc'
      expect(detectHarness()).toBe('claudecode')
    })

    it('returns grok, not claudecode, when GROK_SESSION_ID and a bare ANTHROPIC_API_KEY are both set', () => {
      // Grok reuses Claude Code's own settings.json, so an ambient ANTHROPIC_API_KEY is normal in a grok session; the bare-key claudecode fallback must not preempt the GROK_SESSION_ID branch.
      process.env['GROK_SESSION_ID'] = 'g-1'
      process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
      expect(detectHarness()).toBe('grok')
    })

    it('returns codex, not claudecode, when CODEX_SESSION_ID and a bare ANTHROPIC_API_KEY are both set', () => {
      process.env['CODEX_SESSION_ID'] = 'abc'
      process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
      expect(detectHarness()).toBe('codex')
    })

    it('a Claude Code run with HERMES_HOME exported is claudecode, not hermes (item 4)', () => {
      process.env['HERMES_HOME'] = '/home/hermes'
      process.env['CLAUDE_CODE_VERSION'] = '1.0'
      expect(detectHarness()).toBe('claudecode')
    })

    it('prefers claudecode over hermes when both signals are present (item 4)', () => {
      process.env['HERMES_SESSION_ID'] = 'h-1'
      process.env['CLAUDE_CODE_VERSION'] = '1.0'
      expect(detectHarness()).toBe('claudecode')
    })

    it('a Hermes session with a bare ANTHROPIC_API_KEY is still hermes', () => {
      process.env['HERMES_SESSION_ID'] = 'h-1'
      process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
      expect(detectHarness()).toBe('hermes')
    })

    // HAND-DERIVED: the signals are the three explicit Claude Code tests in src/bridges/registry.ts::hasClaudeCodeEnvSignal; no host schema is cited.
    describe('hasClaudeCodeEnvSignal', () => {
      it('is false with no signal, and for a bare ANTHROPIC_API_KEY or the harness override', () => {
        expect(hasClaudeCodeEnvSignal()).toBe(false)
        process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
        expect(hasClaudeCodeEnvSignal()).toBe(false)
        process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
        expect(hasClaudeCodeEnvSignal()).toBe(false)
      })

      it('is true for TERM_PROGRAM=claude-code, and false for another TERM_PROGRAM', () => {
        process.env['TERM_PROGRAM'] = 'vscode'
        expect(hasClaudeCodeEnvSignal()).toBe(false)
        process.env['TERM_PROGRAM'] = 'claude-code'
        expect(hasClaudeCodeEnvSignal()).toBe(true)
      })

      it('is true for CLAUDE_CODE_VERSION, even empty', () => {
        process.env['CLAUDE_CODE_VERSION'] = ''
        expect(hasClaudeCodeEnvSignal()).toBe(true)
      })

      it('is true for a CLAUDE_CODE_SESSION_ID, unless it is the value relay seeded', () => {
        process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-abc'
        expect(hasClaudeCodeEnvSignal()).toBe(true)
        setRelaySeededSessionId('sess-abc')
        try {
          expect(hasClaudeCodeEnvSignal()).toBe(false)
          process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-other'
          expect(hasClaudeCodeEnvSignal()).toBe(true)
        } finally {
          setRelaySeededSessionId(undefined)
        }
      })

      it('reads the env it is given, not process.env', () => {
        expect(hasClaudeCodeEnvSignal({ CLAUDE_CODE_VERSION: '1' })).toBe(true)
        expect(hasClaudeCodeEnvSignal({})).toBe(false)
      })

      it('a bare ANTHROPIC_API_KEY still answers claudecode, and Claude Code wins over HERMES_HOME (item 4)', () => {
        process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
        expect(detectHarness()).toBe('claudecode')
        delete process.env['ANTHROPIC_API_KEY']
        process.env['HERMES_HOME'] = '/tmp/hermes'
        process.env['CLAUDE_CODE_VERSION'] = '1.0'
        expect(hasClaudeCodeEnvSignal()).toBe(true)
        expect(detectHarness()).toBe('claudecode')
      })
    })

    describe('TOKEN_GOAT_HARNESS_OVERRIDE', () => {
      it('takes priority over every other signal', () => {
        process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'opencode'
        process.env['CODEX_SESSION_ID'] = 'abc'
        process.env['CLAUDE_CODE_VERSION'] = '1.0'
        expect(detectHarness()).toBe('opencode')
      })

      it('is case-insensitive and trimmed', () => {
        process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = '  OpenClaw  '
        expect(detectHarness()).toBe('openclaw')
      })

      it('accepts every canonical harness name, including openclaw, pi, copilot_cli, grok, qwen, kimi, vscode, and hermes', () => {
        for (const name of ['claudecode', 'codex', 'opencode', 'gemini', 'hermes', 'openclaw', 'pi', 'copilot_cli', 'grok', 'qwen', 'kimi', 'vscode', 'visualstudio', 'generic']) {
          process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = name
          expect(detectHarness()).toBe(name)
        }
      })

      it('is the only way to resolve pi, since pi has no ambient env-var signal of its own', () => {
        process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'pi'
        expect(detectHarness()).toBe('pi')
      })

      it('is the only way to resolve copilot_cli, since Copilot CLI has no documented ambient env-var signal of its own', () => {
        process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
        expect(detectHarness()).toBe('copilot_cli')
      })

      it('falls through to normal detection when set to an unrecognized value', () => {
        process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'not-a-real-harness'
        process.env['CODEX_SESSION_ID'] = 'abc'
        expect(detectHarness()).toBe('codex')
      })
    })
  })

  describe('getHarnessName caching', () => {
    it('caches the first result across env changes', () => {
      process.env['CODEX_SESSION_ID'] = 'abc'
      expect(getHarnessName()).toBe('codex')
      delete process.env['CODEX_SESSION_ID']
      // Cached: still codex despite env now being empty.
      expect(getHarnessName()).toBe('codex')
    })

    it('cache is cleared by clearModuleCaches', () => {
      process.env['CODEX_SESSION_ID'] = 'abc'
      expect(getHarnessName()).toBe('codex')
      delete process.env['CODEX_SESSION_ID']
      clearModuleCaches()
      expect(getHarnessName()).toBe('generic')
    })
  })
})
