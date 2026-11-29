// Three same-length views of one source line for the text-scanning guards; see the field docs.

/** The three views of one line, with `//` and same-line block comments cut from each. */
export interface CodeHalf {
  /** Comments cut; string, template and regex contents blanked, delimiters kept. */
  readonly code: string
  /** Comments cut; string contents kept, regex contents blanked. */
  readonly text: string
  /** Comments cut; string, template and regex contents kept. */
  readonly live: string
}

/** Characters after which a `/` opens a regex literal rather than dividing; the line start counts too. */
const REGEX_PRECEDERS = '(,=:[!&|?{};'

// Limits: `${...}` in a template is blanked; a literal or block comment across lines ends at its line.
export function codeHalf(line: string): CodeHalf {
  const code: string[] = []
  const text: string[] = []
  const live: string[] = []
  let mode: 'code' | 'literal' | 'regex' = 'code'
  let delimiter = ''
  let inClass = false
  let escaped = false
  let previous = ''
  // Blanks literal or regex content: `code` hides it, `text` hides it unless `keepText`, `live` keeps it.
  const blank = (ch: string, keepText: boolean): void => {
    code.push(' ')
    text.push(keepText ? ch : ' ')
    live.push(ch)
  }
  // Blanks a comment in every view.
  const cut = (): void => {
    code.push(' ')
    text.push(' ')
    live.push(' ')
  }
  const keep = (ch: string): void => {
    code.push(ch)
    text.push(ch)
    live.push(ch)
  }
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i)
    if (mode === 'literal') {
      if (escaped) {
        escaped = false
        blank(ch, true)
      } else if (ch === '\\') {
        escaped = true
        blank(ch, true)
      } else if (ch === delimiter) {
        mode = 'code'
        keep(ch)
        previous = ch
      } else blank(ch, true)
      continue
    }
    if (mode === 'regex') {
      if (escaped) {
        escaped = false
        blank(ch, false)
      } else if (ch === '\\') {
        escaped = true
        blank(ch, false)
      } else if (inClass) {
        if (ch === ']') inClass = false
        blank(ch, false)
      } else if (ch === '[') {
        inClass = true
        blank(ch, false)
      } else if (ch === '/') {
        mode = 'code'
        keep(ch)
        previous = 'a'
      } else blank(ch, false)
      continue
    }
    const next = line.charAt(i + 1)
    if (ch === '/' && next === '/') {
      for (let k = i; k < line.length; k++) cut()
      break
    }
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2)
      const stop = end === -1 ? line.length : end + 2
      for (let k = i; k < stop; k++) cut()
      i = stop - 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      mode = 'literal'
      delimiter = ch
      keep(ch)
      previous = ch
      continue
    }
    if (ch === '/' && (previous === '' || REGEX_PRECEDERS.includes(previous))) {
      mode = 'regex'
      inClass = false
      keep(ch)
      continue
    }
    keep(ch)
    if (ch.trim() !== '') previous = ch
  }
  return { code: code.join(''), text: text.join(''), live: live.join('') }
}
