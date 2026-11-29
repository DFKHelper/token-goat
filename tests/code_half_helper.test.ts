// The shared line stripper behind the text-scanning guards: a `//` inside a string, template or regex literal is not a comment, a division is not a regex, and a site after a literal on the same line stays visible. Provenance: HAND-DERIVED. Each line below is written by hand from the JavaScript rules, independently of codeHalf's scanner, and the expected column is read off the same line.
import { describe, expect, it } from 'vitest'

import { codeHalf } from './helpers/code_half.js'

describe('codeHalf keeps columns and cuts only real comments', () => {
  it('keeps the length of both views equal to the line', () => {
    // HAND-DERIVED: a line with a string, a regex and a trailing comment.
    const line = `const u = "a // b"; const r = /[/]x/; kill(1) // tail`
    const { code, text } = codeHalf(line)
    expect(code.length).toBe(line.length)
    expect(text.length).toBe(line.length)
  })

  it('does not cut at a // inside a double-quoted string', () => {
    // HAND-DERIVED: the URL is string content; the call after the string is code.
    expect(codeHalf('const u = "http://x"; process.kill(pid)').code).toContain('process.kill(pid)')
  })

  it('does not cut at a // inside a single-quoted string', () => {
    // HAND-DERIVED: the `//` sits between single quotes; spawn( follows the string.
    expect(codeHalf("const s = 'a // b'; spawn('x')").code).toContain("spawn('")
  })

  it('does not cut at a // inside a template literal', () => {
    // HAND-DERIVED: the comment-looking text is template content; run( follows the closing backtick.
    expect(codeHalf('const t = `see // docs`; run()').code.endsWith('run()')).toBe(true)
  })

  it('treats a site after the literal "see // docs"; as code', () => {
    // Must flip: a site that follows `"see // docs";` on the same line is still found.
    expect(codeHalf('f("see // docs"); process.kill(pid)').code).toContain('process.kill(pid)')
  })

  it('does not count a site that appears only inside a string literal', () => {
    // Must not flip: the kill call exists only as string content, so the code view has no kill text.
    expect(codeHalf("const s = 'process.kill(pid)'; ok()").code).not.toContain('process.kill')
  })

  it('does not count a site that appears only after // outside a literal', () => {
    // Must not flip: the kill text sits in the trailing comment, so only the call before it is code.
    const { code } = codeHalf('ok(); // process.kill(pid)')
    expect(code).not.toContain('process.kill')
    expect(code).toContain('ok()')
  })

  it('does not count a site inside a same-line block comment', () => {
    // HAND-DERIVED: the block comment holds the kill text; spawn() after it is code.
    const { code } = codeHalf('kill(1) /* process.kill(2) */ spawn()')
    expect(code).not.toContain('process.kill')
    expect(code.endsWith('spawn()')).toBe(true)
  })

  it('keeps a string literal contents in the text view and blanks them in the code view', () => {
    // HAND-DERIVED: a taskkill argument is readable from text, and is not code.
    const { code, text } = codeHalf("spawn('taskkill')")
    const program = 'taskkill'
    expect(text).toContain("'" + program + "'")
    expect(code).not.toContain(program)
  })

  it('does not cut at a // inside a regex literal', () => {
    // HAND-DERIVED: the regex class holds a slash; the regex ends before the semicolon, so kill(1) is code.
    expect(codeHalf('const r = /a[/]b/; kill(1)').code).toContain('kill(1)')
  })

  it('does not open a string at a quote inside a regex literal', () => {
    // HAND-DERIVED: the quote inside the regex is regex content, so kill(1) after it is code.
    expect(codeHalf("const r = /'/; kill(1)").code).toContain('kill(1)')
  })

  it('reads a slash after an operand as division, not as a regex', () => {
    // HAND-DERIVED: `a / b` and `/ c` are divisions; the later call is code.
    expect(codeHalf('const y = a / b / c; kill(1)').code).toContain('kill(1)')
  })

  it('cuts a comment that follows a division', () => {
    // HAND-DERIVED: `a / b` is a division and `// c` is a comment, so only `const x = a / b` is code.
    expect(codeHalf('const x = a / b // c').code.trimEnd()).toBe('const x = a / b')
  })

  it('keeps regex and string contents in the live view and cuts only the comment', () => {
    // HAND-DERIVED: the regex and the string are live code, so only the trailing comment is cut from the live view.
    const { live } = codeHalf("const r = /^\\.env$/; f('a') // process.kill(1)")
    expect(live).toContain('/^\\.env$/')
    expect(live).toContain("'a'")
    expect(live).not.toContain('process.kill')
  })
  it('does not end a string at an escaped quote', () => {
    // HAND-DERIVED: the \' is an escaped quote inside the string, so kill(1) after the closing quote is code.
    expect(codeHalf("const s = 'it\\'s // here'; kill(1)").code).toContain('kill(1)')
  })
})
