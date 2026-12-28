import { describe, expect, it } from 'vitest'
import {
  parseHtml,
  queryHtml,
  outlineHtml,
  formatHtmlOutline,
  lintHtml,
  serializeHtmlNode,
  extractNodeText,
  MAX_HTML_NESTING,
  type HtmlParseOptions,
} from '../src/html_query.js'

describe('HTML5 Parser (parseHtml)', () => {
  it('parses basic nested tags, attributes, and text nodes', () => {
    const html = '<div id="container" class="main-wrap"><p>Hello <strong>World</strong></p></div>'
    const { root, issues } = parseHtml(html)
    expect(issues).toHaveLength(0)
    expect(root.children).toHaveLength(1)

    const div = root.children[0]!
    expect(div.tag).toBe('div')
    expect(div.attributes['id']).toBe('container')
    expect(div.attributes['class']).toBe('main-wrap')
    expect(div.children).toHaveLength(1)

    const p = div.children[0]!
    expect(p.tag).toBe('p')
    expect(p.children).toHaveLength(1)
    expect(p.children[0]!.tag).toBe('strong')
    expect(p.children[0]!.text).toBe('World')
  })

  it('handles HTML5 void tags without breaking nesting hierarchy', () => {
    const html = `
      <form action="/login" method="POST">
        <label>Email</label>
        <input type="email" name="email" required>
        <br>
        <label>Password</label>
        <input type="password" name="password">
        <hr>
        <button type="submit">Log in</button>
      </form>
    `
    const { root, issues } = parseHtml(html)
    expect(issues).toHaveLength(0)
    const form = root.children[0]!
    expect(form.tag).toBe('form')
    // Children of form should contain input, br, hr, button, etc., directly as siblings
    const tags = form.children.map((c) => c.tag)
    expect(tags).toEqual(['label', 'input', 'br', 'label', 'input', 'hr', 'button'])
  })

  it('treats script and style contents as raw text even with angle brackets', () => {
    const html = `
      <div>
        <script>
          if (x < 10 && y > 20) {
            console.log("<div>not a tag</div>");
          }
        </script>
        <p>After script</p>
      </div>
    `
    const { root, issues } = parseHtml(html)
    expect(issues).toHaveLength(0)
    const div = root.children[0]!
    expect(div.children).toHaveLength(2)
    const script = div.children[0]!
    expect(script.tag).toBe('script')
    expect(script.text).toContain('if (x < 10 && y > 20)')
    expect(script.children).toHaveLength(0) // does not parse inner <div> as child

    const p = div.children[1]!
    expect(p.tag).toBe('p')
    expect(p.text).toBe('After script')
  })

  it('ignores comments and DOCTYPE declarations', () => {
    const html = `
      <!DOCTYPE html>
      <!-- This is a comment with <div>inner</div> -->
      <html><body><h1>Title</h1></body></html>
    `
    const { root, issues } = parseHtml(html)
    expect(issues).toHaveLength(0)
    expect(root.children).toHaveLength(1)
    expect(root.children[0]!.tag).toBe('html')
  })
})

describe('CSS Selector Engine (queryHtml)', () => {
  const sample = `
    <!DOCTYPE html>
    <html>
      <head><title>Test Page</title></head>
      <body>
        <div id="main" class="container dark">
          <header>
            <h1 class="heading">Enterprise Title</h1>
            <nav id="nav-bar">
              <a href="/home" class="nav-link active">Home</a>
              <a href="/docs" class="nav-link">Docs</a>
              <a href="https://github.com" target="_blank" class="nav-link external">GitHub</a>
            </nav>
          </header>
          <main>
            <section id="sec-1" class="panel" data-role="admin">
              <h2>Section 1</h2>
              <p class="desc">First paragraph text</p>
            </section>
            <section id="sec-2" class="panel" data-role="user">
              <h2>Section 2</h2>
              <p class="desc">Second paragraph text</p>
            </section>
          </main>
        </div>
      </body>
    </html>
  `

  it('matches by ID selector (#id)', () => {
    const res = queryHtml(sample, '#sec-1')
    expect(res.elements).toHaveLength(1)
    expect(res.elements[0]!.tag).toBe('section')
    expect(res.elements[0]!.attributes['id']).toBe('sec-1')
  })

  it('matches by class selector (.class)', () => {
    const res = queryHtml(sample, '.panel')
    expect(res.elements).toHaveLength(2)
    expect(res.elements[0]!.attributes['id']).toBe('sec-1')
    expect(res.elements[1]!.attributes['id']).toBe('sec-2')
  })

  it('matches compound selectors (tag#id, tag.class)', () => {
    const res1 = queryHtml(sample, 'div#main')
    expect(res1.elements).toHaveLength(1)

    const res2 = queryHtml(sample, 'a.external')
    expect(res2.elements).toHaveLength(1)
    expect(res2.elements[0]!.text).toBe('GitHub')
  })

  it('matches descendant combinators (ancestor descendant)', () => {
    const res = queryHtml(sample, '#main h2')
    expect(res.elements).toHaveLength(2)
    expect(res.elements[0]!.text).toBe('Section 1')
    expect(res.elements[1]!.text).toBe('Section 2')
  })

  it('matches child combinators (parent > child)', () => {
    const res = queryHtml(sample, 'nav > a')
    expect(res.elements).toHaveLength(3)
  })

  it('matches attribute selectors ([attr], [attr=val], [attr^=val])', () => {
    const res1 = queryHtml(sample, '[data-role="admin"]')
    expect(res1.elements).toHaveLength(1)
    expect(res1.elements[0]!.attributes['id']).toBe('sec-1')

    const res2 = queryHtml(sample, 'a[href^="https"]')
    expect(res2.elements).toHaveLength(1)
    expect(res2.elements[0]!.text).toBe('GitHub')

    const res3 = queryHtml(sample, 'a[target]')
    expect(res3.elements).toHaveLength(1)
  })

  it('supports comma-separated union selectors', () => {
    const res = queryHtml(sample, 'h1, h2')
    expect(res.elements).toHaveLength(3)
  })

  it('reads a comma union and a child combinator written without spaces', () => {
    expect(queryHtml(sample, 'h1,h2').elements).toHaveLength(3)
    expect(queryHtml(sample, 'nav>a').elements).toHaveLength(3)
  })

  it('projects attribute values directly via @attr syntax', () => {
    const res = queryHtml(sample, 'nav a@href')
    expect(res.attributeValues).toEqual(['/home', '/docs', 'https://github.com'])
  })

  it('refuses selectors it cannot read instead of matching the parts it skips', () => {
    // Provenance: HAND-DERIVED from the reported symptom: `section:not(.hero)` returned the hero section.
    const html = '<section class="hero">A</section><section class="plain">B</section>'
    expect(() => queryHtml(html, 'section:not(.hero)')).toThrow(/section:not\(\.hero\)/)
    expect(() => queryHtml(html, 'section + section')).toThrow(/\+/)
    expect(() => queryHtml(html, 'h1 ~ p')).toThrow(/~/)
    expect(() => queryHtml(html, 'section[class="hero"')).toThrow(/section\[class="hero"/)
  })

  it('serializes matched node back to clean HTML markup', () => {
    const res = queryHtml(sample, '#sec-1')
    const markup = serializeHtmlNode(res.elements[0]!)
    expect(markup).toContain('<section id="sec-1" class="panel" data-role="admin">')
    expect(markup).toContain('<h2>Section 1</h2>')
    expect(markup).toContain('</section>')
  })

  it('matches attribute selectors with spaces in values', () => {
    const html = `
      <div id="wrap">
        <button title="Click to submit form" data-action="save draft">Save</button>
        <button title="Cancel action" data-action="cancel">Cancel</button>
      </div>
    `
    const res1 = queryHtml(html, '[title="Click to submit form"]')
    expect(res1.elements).toHaveLength(1)
    expect(res1.elements[0]!.attributes['data-action']).toBe('save draft')

    const res2 = queryHtml(html, 'button[data-action="save draft"]')
    expect(res2.elements).toHaveLength(1)
  })

  it('matches compound selectors with chained classes, ids, and multiple attributes', () => {
    const html = `
      <div class="card premium highlight" id="card-1">First</div>
      <div class="card standard" id="card-2">Second</div>
      <input type="text" name="user" class="input primary" required disabled>
    `
    const res1 = queryHtml(html, 'div.card.premium.highlight#card-1')
    expect(res1.elements).toHaveLength(1)
    expect(res1.elements[0]!.attributes['id']).toBe('card-1')

    const res2 = queryHtml(html, '.card.highlight')
    expect(res2.elements).toHaveLength(1)

    const res3 = queryHtml(html, 'input[type="text"][required][disabled]')
    expect(res3.elements).toHaveLength(1)
    expect(res3.elements[0]!.attributes['name']).toBe('user')
  })

  it('preserves mixed content and extracts in-order readable text', () => {
    const html = '<div id="post"><p>Hello <b>bold</b> and <i>italic</i> world! &amp; welcome.</p></div>'
    const res = queryHtml(html, 'p')
    expect(res.elements).toHaveLength(1)
    const p = res.elements[0]!

    // Exact verbatim markup slice from sourceHtml
    const markup = serializeHtmlNode(p, 0, res.sourceHtml)
    expect(markup).toBe('<p>Hello <b>bold</b> and <i>italic</i> world! &amp; welcome.</p>')

    // Readable in-order extracted text
    const text = extractNodeText(p, res.sourceHtml)
    expect(text).toBe('Hello bold and italic world! & welcome.')
  })

  it('scans raw text tags case-insensitively and without allocation overhead', () => {
    const html = `
      <div id="app">
        <SCRIPT type="text/javascript">
          const code = "<p>not a real tag</p>";
        </Script>
        <style>
          .foo > .bar { color: red; }
        </STYLE>
        <span>Content</span>
      </div>
    `
    const { root, issues } = parseHtml(html)
    expect(issues).toHaveLength(0)
    const app = root.children[0]!
    expect(app.children).toHaveLength(3)
    expect(app.children[0]!.tag).toBe('script')
    expect(app.children[1]!.tag).toBe('style')
    expect(app.children[2]!.tag).toBe('span')
    expect(app.children[2]!.text).toBe('Content')
  })
})

describe('HTML Structural Linter (lintHtml)', () => {
  it('returns valid: true for clean, well-formed HTML', () => {
    const html = `
      <!DOCTYPE html>
      <html>
        <head><title>Valid</title></head>
        <body>
          <div id="wrapper">
            <p>Valid text with <a href="#">link</a>.</p>
            <img src="test.png" alt="img">
          </div>
        </body>
      </html>
    `
    const res = lintHtml(html)
    expect(res.valid).toBe(true)
    expect(res.errors).toHaveLength(0)
    expect(res.warnings).toHaveLength(0)
  })

  it('detects unclosed tags and pinpoint line numbers', () => {
    const html = `
      <div id="outer">
        <p>Unclosed paragraph
        <span>Closed span</span>
      </div>
    `
    const res = lintHtml(html)
    expect(res.valid).toBe(false)
    expect(res.errors.some((e) => e.rule === 'unclosed-tag' && e.message.includes('<p>'))).toBe(true)
  })

  it('detects stray/unexpected closing tags', () => {
    const html = `
      <div>
        <p>Text</p>
        </div>
      </div>
    `
    const res = lintHtml(html)
    expect(res.valid).toBe(false)
    expect(res.errors.some((e) => e.rule === 'stray-closing-tag')).toBe(true)
  })

  it('detects duplicate IDs across elements', () => {
    const html = `
      <div id="duplicate-me">First</div>
      <div id="duplicate-me">Second</div>
    `
    const res = lintHtml(html)
    expect(res.valid).toBe(false)
    expect(res.errors.some((e) => e.rule === 'duplicate-id' && e.message.includes('#duplicate-me'))).toBe(true)
  })

  it('reports tag open vs close balancing counts', () => {
    const html = `
      <div>
        <div>
          <p>Text</p>
        </div>
    `
    const res = lintHtml(html)
    expect(res.tagCounts['div']).toBeDefined()
    expect(res.tagCounts['div']!.open).toBe(2)
    expect(res.tagCounts['div']!.close).toBe(1)
    expect(res.tagCounts['div']!.diff).toBe(1)
  })
})

describe('HTML Outliner (outlineHtml & formatHtmlOutline)', () => {
  it('extracts structural overview including title, landmarks, headings, tables, forms', () => {
    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Architecture Review</title>
          <style>body { margin: 0; }</style>
        </head>
        <body>
          <header><nav id="main-nav">Navigation</nav></header>
          <main>
            <h1>System Overview</h1>
            <p>Intro</p>
            <h2>Component Details</h2>
            <table id="metrics-table">
              <thead><tr><th>A</th><th>B</th></tr></thead>
              <tbody>
                <tr><td>1</td><td>2</td></tr>
                <tr><td>3</td><td>4</td></tr>
              </tbody>
            </table>
            <form id="contact-form" action="/api/submit" method="POST">
              <input name="email">
            </form>
          </main>
          <script src="bundle.js"></script>
        </body>
      </html>
    `
    const summary = outlineHtml(html)
    expect(summary.title).toBe('Architecture Review')
    expect(summary.doctype).toBe('html')
    expect(summary.headings).toHaveLength(2)
    expect(summary.headings[0]!.text).toBe('System Overview')
    expect(summary.tables).toHaveLength(1)
    expect(summary.tables[0]!.id).toBe('metrics-table')
    expect(summary.tables[0]!.rows).toBe(3)
    expect(summary.forms).toHaveLength(1)
    expect(summary.forms[0]!.id).toBe('contact-form')
    expect(summary.scripts).toBe(1)
    expect(summary.styles).toBe(1)

    const formatted = formatHtmlOutline(summary)
    expect(formatted).toContain('Title: "Architecture Review"')
    expect(formatted).toContain('[h1] System Overview')
    expect(formatted).toContain('[h2] Component Details')
    expect(formatted).toContain('<table#metrics-table>')
    expect(formatted).toContain('<form#contact-form')
  })
})

describe('HTML nesting depth', () => {
  it('answers a page nested 100,000 deep with a flat tree and a warning, never a stack overflow', () => {
    // Depth reached: elements past MAX_HTML_NESTING are kept as siblings of the element at the cap, so no walker recurses past that depth.
    const html = '<div>'.repeat(100_000) + 'deep'
    const outline = outlineHtml(html)
    // The element at the cap is a leaf one level below it, so the deepest element sits at MAX_HTML_NESTING + 1.
    expect(outline.maxDepth).toBeLessThanOrEqual(MAX_HTML_NESTING + 1)
    const lint = lintHtml(html)
    expect([...lint.errors, ...lint.warnings].some((issue) => issue.rule === 'nesting-depth')).toBe(true)
    expect(() => queryHtml(html, 'div')).not.toThrow()
  })
})

describe('entity decoding in extractNodeText is one pass', () => {
  // HAND-DERIVED: each expected string is the source text after one decoding pass over its character references.
  const textOf = (html: string, selector: string): string => extractNodeText(queryHtml(html, selector).elements[0]!, html)

  it('decodes &amp;lt; to the literal text &lt;, not to <', () => {
    expect(textOf('<p>&amp;lt;</p>', 'p')).toBe('&lt;')
  })

  it('decodes &amp;#39; to the literal text &#39;, not to an apostrophe', () => {
    expect(textOf('<p>&amp;#39;</p>', 'p')).toBe('&#39;')
  })

  it('decodes a plain &amp; to a single ampersand', () => {
    expect(textOf('<p>a &amp; b</p>', 'p')).toBe('a & b')
  })

  it('still decodes &lt;b&gt; to <b>', () => {
    expect(textOf('<p>&lt;b&gt;</p>', 'p')).toBe('<b>')
  })
})

describe('a selector this engine cannot read is refused by queryHtml', () => {
  const page = '<div><p>x</p></div>'

  for (const selector of ['div >', '> p', 'div > > p', 'div,,p', 'div,', ',p']) {
    it(`refuses ${JSON.stringify(selector)} instead of answering with every div or p`, () => {
      expect(() => queryHtml(page, selector)).toThrow(/unsupported selector/)
    })
  }

  // HAND-DERIVED: CSS Selectors Level 3 names + (adjacent sibling) and ~ (general sibling) as combinators.
  for (const selector of ['div + p', 'div+p', 'div ~ p', 'div~p', 'div + p, span', 'div > p + span']) {
    it(`refuses the sibling combinator in ${JSON.stringify(selector)} by name`, () => {
      expect(() => queryHtml(page, selector)).toThrow(/unsupported selector/)
    })
  }

  it('keeps reading + and ~ held inside an attribute selector', () => {
    const doc = '<div data-k="a+b" class="x y"><p>one</p></div><span data-k="a~b">two</span>'
    expect(queryHtml(doc, '[data-k="a+b"]').elements.map((node) => node.tag)).toEqual(['div'])
    expect(queryHtml(doc, '[data-k="a~b"]').elements.map((node) => node.tag)).toEqual(['span'])
    expect(queryHtml(doc, '[class~=y]').elements.map((node) => node.tag)).toEqual(['div'])
  })

  it('still answers a valid child selector, div > p', () => {
    expect(queryHtml(page, 'div > p').elements.map((node) => node.tag)).toEqual(['p'])
  })
})

describe('a slash on a tag is a self-close only where the document allows it', () => {
  // HAND-DERIVED: each expected count follows from the HTML rule that a slash on a standard non-void element is ignored.
  const countOf = (html: string, selector: string, options?: HtmlParseOptions): number =>
    queryHtml(html, selector, options).elements.length

  it('ignores the slash on a standard HTML element, so <div/> stays open and p nests in it', () => {
    expect(countOf('<div/><p>x</p>', 'div > p')).toBe(1)
  })

  it('keeps the slash on a custom element, which closes itself', () => {
    expect(parseHtml('<my-card/><p>x</p>').root.children).toHaveLength(2)
    expect(countOf('<my-card/><p>x</p>', 'my-card > p')).toBe(0)
  })

  it('keeps the slash on a PascalCase component name', () => {
    expect(countOf('<Button/><p>x</p>', 'button > p')).toBe(0)
  })

  it('keeps the slash inside svg, so a path after a self-closed circle stays its sibling', () => {
    expect(countOf('<svg><circle r="1"/><path d="M0"/></svg>', 'svg > path')).toBe(1)
  })

  it('keeps the slash in an XML document marked by its declaration', () => {
    expect(countOf('<?xml version="1.0"?><div/><p>x</p>', 'div > p')).toBe(0)
  })

  it('keeps the slash in an XHTML document marked by its doctype', () => {
    const xhtml = '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x.dtd"><html><body><div/><p>x</p></body></html>'
    expect(countOf(xhtml, 'div > p')).toBe(0)
  })

  it('ignores the slash in plain HTML but keeps it when the caller marks Vue, Svelte or Astro content', () => {
    expect(countOf('<div/><p>x</p>', 'div > p')).toBe(1)
    expect(countOf('<div/><p>x</p>', 'div > p', { componentSyntax: true })).toBe(0)
  })
})

describe('omitted end tags close implicitly (w276 case 6)', () => {
  // HAND-DERIVED from the HTML Living Standard's optional end tag rules (https://html.spec.whatwg.org/multipage/syntax.html#optional-tags).
  type Node = ReturnType<typeof parseHtml>['root']
  const collect = (node: Node, tag: string): Node[] => [...(node.tag === tag ? [node] : []), ...node.children.flatMap((c) => collect(c, tag))]

  it('a table without </td> keeps one cell per td, sibling cells, and raises no unclosed-tag error', () => {
    const { root, issues } = parseHtml('<table><tr><td>a<td>b<tr><td>c</table>')
    const rows = collect(root, 'tr')
    expect(rows.length).toBe(2)
    expect(rows[0]!.children.map((c) => c.tag)).toEqual(['td', 'td'])
    expect(rows[1]!.children.map((c) => c.tag)).toEqual(['td'])
    expect(issues.filter((i) => i.rule === 'unclosed-tag')).toEqual([])
  })

  it('an inner li in a nested list does not close the outer li', () => {
    const { root } = parseHtml('<ul><li>one<ul><li>inner</ul><li>two</ul>')
    const outer = root.children[0]!
    expect(outer.children.map((c) => c.tag)).toEqual(['li', 'li'])
    expect(outer.children[0]!.children.map((c) => c.tag)).toEqual(['ul'])
    expect(collect(outer, 'li').length).toBe(3)
  })

  it('p, dt, dd and option close a sibling of the same kind', () => {
    expect(collect(parseHtml('<div><p>a<p>b</div>').root, 'p').map((p) => p.parent!.tag)).toEqual(['div', 'div'])
    expect(collect(parseHtml('<dl><dt>a<dd>b<dt>c</dl>').root, 'dl')[0]!.children.map((c) => c.tag)).toEqual(['dt', 'dd', 'dt'])
    expect(collect(parseHtml('<select><option>a<option>b</select>').root, 'select')[0]!.children.map((c) => c.tag)).toEqual(['option', 'option'])
  })

  it('a page with every end tag parses as before, with no issues', () => {
    const { root, issues } = parseHtml('<table><tr><td>a</td><td>b</td></tr></table><ul><li>x</li><li>y</li></ul>')
    expect(collect(root, 'td').length).toBe(2)
    expect(collect(root, 'li').length).toBe(2)
    expect(issues).toEqual([])
  })
})
