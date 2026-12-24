/** Markdown heading extraction and formatting for large-file hints. Provides utilities to parse markdown/RST files, extract heading structure, and format user-friendly hints suggesting the token-goat section command. */

import { ATX_CLASS_BREAK_RE, matchAtxHeading } from '../line_matchers.js'
import { eachUnfencedLine } from '../markdown_lines.js'
import { frontMatterEndIndex } from '../markdown_frontmatter.js'
import { displaySafeText } from '../paths.js'
import { quotedArg } from '../hint_suggestion_guard.js'
import { sourceLines } from '../source_lines.js'

/** Extract markdown headings (H1-H3 by default; H1-H6 when `limit` is Infinity) with their byte offsets */
export interface MarkdownHeading {
  level: number // 1-3 for a display-hint (finite limit) call, 1-6 for an Infinity-limit call
  text: string // heading text (stripped of #s)
  lineNumber: number // 1-based
}

/** Size threshold (bytes) above which to analyze markdown files for structure. */
export const MARKDOWN_SIZE_THRESHOLD = 4000

/** Maximum number of headings to extract and display. */
const MAX_HEADINGS = 40

/** Maximum number of output lines in the formatted heading tree. */
const MAX_OUTPUT_LINES = 60

/** Extract markdown headings. Parses ATX headings (# through ######) only — no setext style. Skips headings inside fenced code blocks (``` or ~~~ fences). @param limit Maximum number of headings to extract. Defaults to MAX_HEADINGS (40) for display hints, which also restricts extraction to H1-H3 for a readable outline. Pass Infinity for indexing/embedding to capture all headings, H1 through H6. */
export function extractMarkdownHeadings(content: string, limit: number = MAX_HEADINGS): MarkdownHeading[] {
  const headings: MarkdownHeading[] = []
  const lines = sourceLines(content)
  // Front matter is metadata, not prose: start after it so its closing fence cannot underline a key as a setext heading.
  const fmEnd = frontMatterEndIndex(lines)
  const unfenced = Array.from(eachUnfencedLine(lines)).filter(([i]) => i >= fmEnd)
  // Index in `unfenced` of the first line of the open paragraph, or -1 when no paragraph is open.
  let paraStart = -1

  for (let u = 0; u < unfenced.length; u++) {
    const [i, line] = unfenced[u]!
    if (!line) {
      paraStart = -1
      continue
    }
    // Seven or more hashes is no heading, and the setext check below skips any line starting with `#`.
    const atx = matchAtxHeading(line, ATX_CLASS_BREAK_RE, true)
    if (atx !== null) {
      const maxLevel = limit === Infinity ? 6 : 3
      if (atx.level <= maxLevel && atx.name) {
        headings.push({
          level: atx.level,
          text: atx.name,
          lineNumber: i + 1,
        })
        if (headings.length >= limit) break
      }
      paraStart = -1
      continue
    }

    // A paragraph is a run of adjacent text lines; a gap (blank line, fence) ends it. The whole paragraph above an underline is the heading.
    if (paraStart !== -1 && i !== unfenced[u - 1]![0] + 1) paraStart = -1
    const trimmed = line.trim()
    if (paraStart !== -1 && /^(=+|-+)$/.test(trimmed)) {
      headings.push({
        level: trimmed.startsWith('=') ? 1 : 2,
        text: unfenced
          .slice(paraStart, u)
          .map(([, text]) => text.trim())
          .join(' '),
        lineNumber: unfenced[paraStart]![0] + 1,
      })
      paraStart = -1
      if (headings.length >= limit) break
      continue
    }
    const isText =
      trimmed !== '' &&
      !trimmed.startsWith('#') &&
      !trimmed.startsWith('|') &&
      !trimmed.startsWith('```') &&
      !trimmed.startsWith('~~~') &&
      !/^([-*+]|\d+\.)\s/.test(trimmed) &&
      !/^(=+|-+)$/.test(trimmed)
    if (!isText) paraStart = -1
    else if (paraStart === -1) paraStart = u
  }

  return headings
}

/** A heading-tree hint split by provenance: `guidance` is token-goat's own authored instruction text (safe to show unfenced), `sectionsList` is the file-derived heading text (untrusted — callers must fence it). Concatenating `guidance + '\n' + sectionsList` reproduces exactly what `formatHeadingTree` returns as a single string. */
export interface HeadingTreeParts {
  guidance: string
  sectionsList: string
}

/** Format headings as a compact hint block for user display, split by provenance. Handles duplicate headings by appending #2, #3 etc. Caps output at MAX_OUTPUT_LINES. */
export function formatHeadingTreeParts(headings: MarkdownHeading[], filePath: string): HeadingTreeParts {
  if (headings.length === 0) return { guidance: '', sectionsList: '' }

  const seenTexts = new Map<string, number>()
  const dedupedHeadings: Array<{ text: string; level: number }> = []

  for (const h of headings) {
    const count = (seenTexts.get(h.text) ?? 0) + 1
    seenTexts.set(h.text, count)

    const suffix = count > 1 ? ` #${count}` : ''
    dedupedHeadings.push({
      text: h.text + suffix,
      level: h.level,
    })
  }

  const guidanceLines: string[] = []
  guidanceLines.push(`Large markdown file (${headings.length} headings). Use token-goat section to read a specific section:`)
  guidanceLines.push(`  token-goat section ${quotedArg(`${filePath}::Heading Name`)}`)
  guidanceLines.push(`  Tip: an unambiguous heading prefix also resolves (e.g. "Lesson 16" instead of the full heading text) — shorter to type and avoids shell-quoting issues with punctuation in long headings.`)
  guidanceLines.push(``)
  guidanceLines.push(`Sections:`)

  const sectionLines: string[] = []
  let headingsAdded = 0
  for (const h of dedupedHeadings) {
    // Check if adding this heading would exceed the limit. Account for the guidance lines plus this line, same budget the original single-block format used.
    if (guidanceLines.length + sectionLines.length + 1 >= MAX_OUTPUT_LINES) {
      const remaining = dedupedHeadings.length - headingsAdded
      sectionLines.push(`  ... (${remaining} more headings)`)
      break
    }

    const indent = h.level === 1 ? '' : h.level === 2 ? '  ' : '    '
    const marker = '#'.repeat(h.level)
    // Heading text is the read file's own content, listed here outside any fence: escape it so a heading shaped like a token-goat marker cannot speak as one.
    sectionLines.push(`  ${indent}${marker} ${displaySafeText(h.text)}`)
    headingsAdded++
  }

  return { guidance: guidanceLines.join('\n'), sectionsList: sectionLines.join('\n') }
}

/** The refusal for a repeated Read whose heading tree was already shown: the reason, then the one runnable section command the caller built. */
export function formatRepeatedHeadingHint(sectionCommand: string): string {
  return `Refused: the heading tree for this file was already shown. Read the one section you need: ${sectionCommand}`
}

/** Format headings as a compact hint block for user display. Handles duplicate headings by appending #2, #3 etc. Caps output at MAX_OUTPUT_LINES. Returns token-goat's own instructions and the file-derived heading list concatenated into one string. Callers that must fence untrusted content separately from trusted instructions (see CLAUDE.arch.md::Security Boundaries) should use `formatHeadingTreeParts` instead. */
export function formatHeadingTree(headings: MarkdownHeading[], filePath: string): string {
  const { guidance, sectionsList } = formatHeadingTreeParts(headings, filePath)
  if (guidance === '' && sectionsList === '') return ''
  return guidance + '\n' + sectionsList
}

/** Per-file well-known section shortcuts */
export const WELL_KNOWN_SECTIONS: Record<string, string[]> = {
  'CHANGELOG.md': ['Unreleased'],
  'README.md': ['Install', 'Usage', 'API', 'Configuration', 'Getting Started'],
  'CONTRIBUTING.md': ['Setup', 'Commands', 'Testing', 'Development'],
  'CLAUDE.md': ['Commands', 'Architecture'],
  'CLAUDE.arch.md': ['Component Map', 'Architecture'],
}

/** Get well-known sections for a given basename. Returns an empty array if the file is not recognized. */
export function getWellKnownSections(basename: string): string[] {
  return WELL_KNOWN_SECTIONS[basename] ?? []
}

/** Extract the most recent versioned heading from CHANGELOG.md content. Returns a section command string for the most recent version after Unreleased, or empty string if none found. A changelog is not guaranteed to carry the Keep-a-Changelog "## [Unreleased]" placeholder -- many projects omit it once there's nothing pending, or never adopted the convention at all. Requiring it as a precondition meant a changelog with real version headings but no Unreleased section always returned '', silently disabling this hint. If no Unreleased header is ever seen, fall back to the first version heading found -- the intent is "point at the most recent real version", not "require the Unreleased placeholder to exist". */
export interface ChangelogVersionHintOptions {
  readonly consumedSections?: ReadonlySet<string>
  readonly sectionCommand?: (target: string) => string
}

export function extractChangelogVersionHint(
  content: string,
  filePath: string,
  options: ChangelogVersionHintOptions = {},
): string {
  const lines = sourceLines(content)
  const headingsByLine = new Map(
    extractMarkdownHeadings(content, Infinity).map((heading) => [heading.lineNumber, heading.text.trim()] as const),
  )
  let foundUnreleased = false
  let firstAvailableVersion: string | null = null
  const isAvailable = (version: string, heading: string | undefined): boolean =>
    options.consumedSections?.has(version) !== true &&
    (heading === undefined || options.consumedSections?.has(heading) !== true)
  const sectionCommand =
    options.sectionCommand ?? ((target: string) => `token-goat section ${quotedArg(`${filePath}::${target}`)}`)
  for (const [index, line] of lines.entries()) {
    const m = /^##\s+(\[?[\d]+\.[\d]+\.[\d]+\]?)/.exec(line)
    if (m) {
      const version = m[1] as string
      const heading = headingsByLine.get(index + 1)
      if (firstAvailableVersion === null && isAvailable(version, heading)) firstAvailableVersion = version
      if (foundUnreleased && isAvailable(version, heading)) return ` | ${sectionCommand(version)}`
    }
    if (/^##\s+\[?unreleased\]?/i.test(line)) {
      foundUnreleased = true
    }
  }
  if (!foundUnreleased && firstAvailableVersion !== null) {
    return ` | ${sectionCommand(firstAvailableVersion)}`
  }
  return ''
}
