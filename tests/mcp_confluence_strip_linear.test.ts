import { describe, expect, it } from 'vitest'
import { stripConfluenceHtml } from '../src/mcp_compress_packs.js'

// Provenance: HAND-DERIVED. oldStrip is src/mcp_compress_packs.ts::stripConfluenceHtml as it stood before the single-pass rewrite (4d109cb71), copied verbatim except for the placeholder text; the table rows hold the rewrite to the answers the old code gave on ordinary pages (taken by running it, not by reading the new code), and the fuzz rows hold it to the old answers on random pages built from well-formed and broken tags.
function oldStrip(value: string): string {
  const cdataPlaceholders: string[] = []
  let text = value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, (_match, cdata) => {
    const idx = cdataPlaceholders.length
    cdataPlaceholders.push(cdata)
    return `___TG_CDATA_${idx}___`
  })
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  text = text.replace(/<ri:[a-z0-9_-]+\b([^>]*)\/?>/gi, (_match, attrsStr: string) => {
    const extractAttr = (name: string): string | undefined => {
      const re = new RegExp(`\\bri:${name}=(?:"([^"]*)"|'([^']*)')`, 'i')
      const m = re.exec(attrsStr)
      return m ? (m[1] ?? m[2]) : undefined
    }
    const val = extractAttr('content-title') ?? extractAttr('filename') ?? extractAttr('value') ?? extractAttr('username') ?? extractAttr('space-key')
    return val !== undefined && val.length > 0 ? ` [${val}] ` : ' '
  })
  text = text.replace(/<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_match, d, s, linkText) => {
    const href = d ?? s ?? ''
    const cleanText = linkText.replace(/<[^>]+>/g, '').trim()
    return cleanText.length > 0 ? ` [${cleanText}](${href}) ` : ` ${href} `
  })
  text = text.replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
  for (let i = 0; i < cdataPlaceholders.length; i++) {
    const payload = cdataPlaceholders[i] ?? ''
    text = text.replace(`___TG_CDATA_${i}___`, () => payload)
  }
  return text
}

// Provenance: HAND-DERIVED for the page text; the expected text of each row is the output of the old code on that page (run before the rewrite), except the rows named in the placeholder block below, which are written by hand.
const ORDINARY_PAGES: Array<[string, string, string]> = [
  ['paragraphs and entities', '<p>Hello &amp; welcome</p>\n<p>Second &lt;b&gt; line</p>', 'Hello & welcome\n Second <b> line'],
  ['nested tags', '<div><p>one <strong>two <em>three</em></strong></p><ul><li>a</li><li>b</li></ul></div>', 'one two three a b'],
  ['a link with a nested tag', '<p>See <a href="https://x.test/a?b=1&amp;c=2">the <b>docs</b></a> now</p>', 'See [the docs](https://x.test/a?b=1&c=2) now'],
  ['single quoted href and an anchor with no href', '<a class="k" href=\'/wiki/Page\' title="t">Page</a> and <a name="anchor">no href</a>', '[Page](/wiki/Page) and no href'],
  ['a link with no text', '<a href="https://x.test/"><img src="i.png"/></a> end', 'https://x.test/ end'],
  ['two links', '<a href="a">A</a> mid <a href="b">B</a>', '[A](a) mid [B](b)'],
  ['upper case link', '<A HREF="u">Up</A> tail', '[Up](u) tail'],
  ['a script block', 'before<script type="text/javascript">var a = "<p>x</p>"; if (a < 2) {}</script>after', 'beforeafter'],
  ['style blocks in two cases', 'a<style>p { color: red }</style>b<STYLE>x</STYLE>c', 'abc'],
  ['a script never closed', 'a<script>var x = 1; <p>kept</p> tail', 'a var x = 1; kept tail'],
  ['a script end with a space', 'a<script>x</script >b', 'ab'],
  ['a CDATA body', '<ac:plain-text-body><![CDATA[if (a < b && c > d) { x = "&amp;" }]]></ac:plain-text-body>', 'if (a < b && c > d) { x = "&amp;" }'],
  ['two CDATA bodies with replacement tokens', '<![CDATA[one <b>]]> mid <![CDATA[two $& $$ ]]>', 'one <b> mid two $& $$ '],
  ['a CDATA never closed', 'x <![CDATA[never closed <p>y</p>', 'x y'],
  ['a page reference', '<ac:link><ri:page ri:content-title="Home Page" ri:space-key="DOC"/></ac:link>', '[Home Page]'],
  ['attachment, user and url references', '<ri:attachment ri:filename="f.png"></ri:attachment><ri:user ri:username="bob"/><ri:url ri:value="http://u"/>', '[f.png] [bob] [http://u]'],
  ['references with no usable attribute', 'a<ri:page />b<ri:space ri:space-key="S">c', 'a b [S] c'],
  ['a single quoted reference', "<ri:page ri:content-title='It is'/>", '[It is]'],
  ['a macro', '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Note</p></ac:rich-text-body></ac:structured-macro>', 'Note'],
  ['entities', '&nbsp;a&#160;b &quot;q&quot; &#39;s&#39; &apos;t&apos; &amp;lt;', 'a b "q" \'s\' \'t\' &lt;'],
  ['white space runs', 'a   b \n  c\t\td \t\n e', 'a b\n c d\n e'],
  ['an opened tag at the end', '<p>text</p><div class="x', 'text <div class="x'],
  ['an opened tag in the middle', 'one <b two', 'one <b two'],
  ['comments', 'x <!-- note --> y <!-- two -->', 'x y'],
  ['one of everything', '<h1>T</h1><p>Intro <a href="u">l</a></p><script>s</script><![CDATA[c]]><ri:page ri:content-title="P"/><style>z</style>end <b', 'T Intro [l](u) c [P] end <b'],
  ['a less-than sign in text', '1 < 2 and 3 > 2 <> x', '1 2 <> x'],
  ['doubled angle brackets', 'a <<b>> c', 'a > c'],
]

describe('a wiki page is stripped in one pass', () => {
  for (const [label, page, expected] of ORDINARY_PAGES) {
    it(`reads ${label} as the old code did`, () => {
      expect(oldStrip(page)).toBe(expected)
      expect(stripConfluenceHtml(page)).toBe(expected)
    })
  }

  // Provenance: HAND-DERIVED. The old code swapped the first copy of the placeholder text back, so a page that held `___TG_CDATA_0___` before a CDATA section got the payload in the wrong place; each expected text is written out by hand from the page.
  it('keeps text that looks like a placeholder where the page put it', () => {
    expect(stripConfluenceHtml('___TG_CDATA_0___ <![CDATA[real]]>')).toBe('___TG_CDATA_0___ real')
    expect(stripConfluenceHtml('<![CDATA[a]]><![CDATA[b]]> ___TG_CDATA_1___')).toBe('ab ___TG_CDATA_1___')
    expect(stripConfluenceHtml('<![CDATA[___TG_CDATA_1___]]> <![CDATA[second]]>')).toBe('___TG_CDATA_1___ second')
    expect(stripConfluenceHtml('___TG_CDATA_0___ <![CDATA[___TG_CDATA_0___]]> ___TG_CDATA_0___')).toBe('___TG_CDATA_0___ ___TG_CDATA_0___ ___TG_CDATA_0___')
  })

  // Provenance: HAND-DERIVED. Tokens are well-formed and broken pieces of a wiki page; the old code is the oracle on small pages (no page holds the placeholder text, which the old code mishandled).
  it('agrees with the old code on random small pages', () => {
    const tokens = [
      '<p>', '</p>', 'text', ' ', '\n', '\t', '&amp;', '&lt;', '&nbsp;', '<', '>', '"', "'", '<b', ' href="z"', '<!-- c -->',
      '<a href="x">', '<a href=\'q\'>', '<A HREF="u">', '<a name="n">', '<a ', '</a>', '</A>',
      '<script>', '<script type="x">', '<script ', '</script>', '</SCRIPT >', '<style>', '</style>',
      '<![CDATA[', 'cd <b> ]]>', ']]>', '<![CDATA[x]]>',
      '<ri:page ri:content-title="P"/>', '<ri:user ri:username="u">', '<ri:attachment ri:filename=\'f\'/>', '<ri:page ', '<ri:space ri:space-key="S"',
    ]
    let seed = 20261228
    const rand = (): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    for (let i = 0; i < 6000; i++) {
      let page = ''
      const len = 1 + Math.floor(rand() * 14)
      for (let j = 0; j < len; j++) page += tokens[Math.floor(rand() * tokens.length)] as string
      expect(stripConfluenceHtml(page), JSON.stringify(page)).toBe(oldStrip(page))
    }
  })

  // Each shape below is an opening that never finds its end, repeated. The old patterns scan to the end of the text from every opening, so the time grows with the square of the page; each size is chosen so the old code needs more than the 60 s a row is given (measured at 80,000 characters: 1467, 968, 369, 326, 199, 97 and 88 ms). No clock is read: the row finishes, or the run does not.
  const HOSTILE: Array<[string, string, number, string]> = [
    ['a run of <', '<', 600_000, 'same'],
    ['<a repeated with no >', '<a ', 720_000, 'same'],
    ['<!-- repeated', '<!--', 1_150_000, 'same'],
    ['<ri:page repeated with no >', '<ri:page ', 1_250_000, 'same'],
    ['<![CDATA[ repeated with no end', '<![CDATA[', 1_600_000, 'same'],
    ['<script> never closed', '<script>', 2_300_000, 'empty'],
    ['a run of spaces', ' ', 500_000, 'empty'],
    ['<a href> never closed', '<a href="x">', 4_000_000, 'empty'],
  ]
  for (const [label, unit, size, kind] of HOSTILE) {
    it(`finishes on ${label}`, () => {
      const text = unit.repeat(Math.floor(size / unit.length))
      expect(stripConfluenceHtml(text)).toBe(kind === 'same' ? text.trim() : '')
    })
  }
})
