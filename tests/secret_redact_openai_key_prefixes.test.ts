import { describe, expect, it } from 'vitest'

import { redactSecrets } from '../src/secret_redact.js'

// FORMAT-DERIVED: the prefixes `sk-proj-`, `sk-svcacct-` and `sk-admin-` come from gitleaks' openai-api-key rule, https://raw.githubusercontent.com/gitleaks/gitleaks/master/cmd/generate/config/rules/openai.go (read 2026-12-27); the bodies below are invented.
const BODY = 'Qv7_Lm2-Xz9Ra4Tb6Ny8Hc3Wd5Pf1Ke0Jg'

describe('bare OpenAI keys of every published prefix are masked', () => {
  for (const prefix of ['sk-proj-', 'sk-svcacct-', 'sk-admin-']) {
    it(`${prefix} key`, () => {
      const out = redactSecrets(`OPENAI=${prefix}${BODY} and more`)
      expect(out.text).not.toContain(BODY)
      expect(out.count).toBeGreaterThan(0)
    })
    it(`${prefix} key in prose without a name in front`, () => {
      const out = redactSecrets(`use ${prefix}${BODY} for the call`)
      expect(out.text).not.toContain(BODY)
      expect(out.text).toContain('for the call')
    })
  }

  it('ordinary hyphenated words stay readable', () => {
    const text = 'the sk-learn-style-pipeline-config-name and sk-admin-panel stay as written'
    expect(redactSecrets(text).text).toBe(text)
  })
})
