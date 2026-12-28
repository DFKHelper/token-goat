import { describe, expect, it, vi } from 'vitest'
import { inlineCheckMarks, inlineRunSeparators } from '../src/docx_extract.js'

// Provenance: HAND-DERIVED. The two functions below are the patterns of src/docx_extract.ts before the single-pass rewrite, copied verbatim; the fuzz rows hold the rewrite to their answers on well-formed fields. The element grammar is ECMA-376 Part 1, 17.16.5.7 (w:checkBox in w:ffData in w:fldChar) and 17.3.3.30 (w:sym).
const WINGDINGS_MARKS: Record<number, string> = { 0xfc: '\u2713', 0xfb: '\u2717', 0xfe: '\u2611', 0xfd: '\u2612', 0xa8: '\u2610' }

function oldInlineCheckMarks(xml: string): string {
  const isOn = (v: string | undefined): boolean => v === undefined || /^(?:1|true|on)$/i.test(v)
  return xml
    .replace(/<w:fldChar\b[^>]*>\s*<w:ffData>(?:(?!<\/w:ffData>)[\s\S])*?<w:checkBox>([\s\S]*?)<\/w:checkBox>[\s\S]*?<\/w:ffData>\s*<\/w:fldChar>/g, (_all, box: string) => {
      const checked = /<w:checked(?:\s+w:val="([^"]*)")?\s*\/>/.exec(box)
      const dflt = /<w:default(?:\s+w:val="([^"]*)")?\s*\/>/.exec(box)
      const on = checked !== null ? isOn(checked[1]) : dflt !== null && isOn(dflt[1])
      return `<w:t>${on ? '\u2611' : '\u2610'}</w:t>`
    })
    .replace(/<w:sym\b[^>]*\bw:font="Wingdings\d?"[^>]*\bw:char="([0-9A-Fa-f]{4})"[^>]*\/>/g, (all, hex: string) => {
      const mark = WINGDINGS_MARKS[parseInt(hex, 16) & 0xff]
      return mark === undefined ? all : `<w:t>${mark}</w:t>`
    })
}

function oldInlineRunSeparators(xml: string): string {
  return xml.replace(/<w:tab\s*\/>/g, '<w:t>\t</w:t>').replace(/<w:noBreakHyphen\s*\/>/g, '<w:t>-</w:t>').replace(/<w:(?:br|cr)(?:\s[^/>]*)?\/>/g, '<w:t>\n</w:t>')
}

function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function fuzz(tokens: readonly string[], seed: number, count: number, maxTokens: number): string[] {
  const rand = mulberry32(seed)
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    let s = ''
    const len = 1 + Math.floor(rand() * maxTokens)
    for (let j = 0; j < len; j++) s += tokens[Math.floor(rand() * tokens.length)] as string
    out.push(s)
  }
  return out
}

const FIELD = (box: string): string => `<w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="c"/><w:enabled/>${box}</w:ffData></w:fldChar>`

describe('check boxes and marks read in one pass', () => {
  it('a field with a box reads as its glyph, ticked by w:checked then by w:default', () => {
    expect(inlineCheckMarks(FIELD('<w:checkBox><w:sizeAuto/><w:default w:val="0"/><w:checked/></w:checkBox>'))).toBe('<w:t>\u2611</w:t>')
    expect(inlineCheckMarks(FIELD('<w:checkBox><w:sizeAuto/><w:default w:val="1"/><w:checked w:val="false"/></w:checkBox>'))).toBe('<w:t>\u2610</w:t>')
    expect(inlineCheckMarks(FIELD('<w:checkBox><w:default w:val="on"/></w:checkBox>'))).toBe('<w:t>\u2611</w:t>')
    expect(inlineCheckMarks(FIELD('<w:checkBox/>'))).toBe(FIELD('<w:checkBox/>'))
    expect(inlineCheckMarks('<w:sym w:font="Wingdings" w:char="F0FC"/>')).toBe('<w:t>\u2713</w:t>')
    expect(inlineCheckMarks('<w:sym w:font="Wingdings" w:char="F041"/>')).toBe('<w:sym w:font="Wingdings" w:char="F041"/>')
  })

  it('agrees with the old patterns on well-formed fields, marks and separators', () => {
    const tokens = [
      FIELD('<w:checkBox><w:default w:val="1"/></w:checkBox>'),
      FIELD('<w:checkBox><w:checked w:val="0"/></w:checkBox>'),
      FIELD('<w:checkBox><w:checked/></w:checkBox>'),
      FIELD('<w:textInput/>'),
      '<w:fldChar w:fldCharType="end"/>',
      '<w:sym w:font="Wingdings" w:char="F0FC"/>', '<w:sym w:font="Wingdings2" w:char="F0A8"/>', '<w:sym w:font="Symbol" w:char="F0FC"/>', '<w:sym w:char="F0FB" w:font="Wingdings"/>',
      '<w:r><w:t>x</w:t></w:r>', ' ', '\n', '<w:tab/>', '<w:br w:type="page"/>', '<w:cr/>', '<w:noBreakHyphen/>', '<w:tabs><w:tab w:val="left" w:pos="1"/></w:tabs>', '<w:brx/>',
    ]
    for (const s of fuzz(tokens, 41, 4000, 12)) {
      expect(inlineCheckMarks(s), JSON.stringify(s)).toEqual(oldInlineCheckMarks(s))
      expect(inlineRunSeparators(s), JSON.stringify(s)).toEqual(oldInlineRunSeparators(s))
    }
  })

  // Each shape below is an opening that never closes, repeated; the old patterns scan to the end of the text from every opening (150,000 characters took 37 s), so an input this size never finishes on them. No clock: the row finishes, or the run does not.
  const HOSTILE: Record<string, string> = {
    'an ffData that never closes': '<w:fldChar><w:ffData>',
    'a field whose ffData is not followed by a fldChar end': '<w:fldChar><w:ffData><w:checkBox></w:checkBox></w:ffData><w:x/></w:fldChar>',
    'a fldChar opening with no >': '<w:fldChar w:a="1" ',
    'a sym opening with no >': '<w:sym w:font="Wingdings" w:a="1" ',
    'a sym with many fonts and no char': '<w:sym w:font="Wingdings" ',
    'a br opening with no />': '<w:br w:type="x" ',
    'a cr opening with no />': '<w:cr w:type="x" ',
  }
  for (const [label, unit] of Object.entries(HOSTILE)) {
    it(`finishes on ${label}`, () => {
      const text = unit.repeat(Math.ceil(400_000 / unit.length))
      expect(inlineCheckMarks(text)).toBe(text)
      expect(inlineRunSeparators(text)).toBe(text)
    })
  }

  // Provenance: HAND-DERIVED. Many openings share one ffData end, and the end is followed by spaces with no fldChar end; the count is of the sticky end-of-field matches, so no clock is read and the row does not depend on the machine.
  it('judges the end of a form field once, however many openings share it', () => {
    const opens = 400
    const text = `${'<w:fldChar><w:ffData>'.repeat(opens)}<w:checkBox><w:default w:val="1"/></w:checkBox></w:ffData>${' '.repeat(5000)}<w:t>x</w:t>`
    const exec = RegExp.prototype.exec
    let ends = 0
    const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, s: string) {
      if (this.sticky && this.source.includes('fldChar')) ends++
      return exec.call(this, s)
    })
    try {
      expect(inlineCheckMarks(text)).toBe(text)
    } finally {
      spy.mockRestore()
    }
    expect(ends).toBeLessThanOrEqual(1)
  })

  it('still closes the first opening that reaches a real fldChar end after a shared ffData end', () => {
    const text = `<w:fldChar><w:ffData><w:fldChar><w:ffData><w:checkBox><w:default w:val="1"/></w:checkBox></w:ffData>   </w:fldChar>`
    expect(inlineCheckMarks(text)).toBe(oldInlineCheckMarks(text))
  })
})
