// PROVENANCE HAND-DERIVED: String.prototype.replace reads `$$` as one `$` in a replacement string (ECMAScript GetSubstitution); the subject below is computed independently of the router.
import { describe, expect, it } from 'vitest'
import { classify } from '../src/answer_router.js'
import { quotedArg } from '../src/hint_suggestion_guard.js'

describe('the second question keeps a subject with dollar signs', () => {
  it('writes `$$props` and `$&x` as typed', () => {
    for (const name of ['$$props', 'a$&b', "c$'d"]) {
      const cls = classify(`where is ${name} defined and what calls it`)
      expect(cls?.rest).toBe(`what calls ${name}`)
    }
  })

  it('prints the second question as a command that holds the name literally', () => {
    const cls = classify('where is $$props defined and what calls it')
    expect(quotedArg(cls?.rest ?? '')).toBe("'what calls $$props'")
  })
})
