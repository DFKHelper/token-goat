/** Zero-dependency WebVTT/SRT transcript reader. Both formats are cue blocks of `TIMESTAMP --> TIMESTAMP` followed by one or more text lines, separated by a blank line. VTT timestamps use `.` for the millisecond separator and allow an optional cue identifier line and trailing cue-settings after the arrow; SRT timestamps use `,` and always prefix each cue with a numeric index line. A speaker is read from a leading `<v Name>` tag (VTT, e.g. Teams-exported captions) or a leading `Name:` prefix (common in both formats when the source tool doesn't use `<v>` tags). */

import * as fs from 'node:fs'
import { compileGuardedRegex } from './regex_guard.js'
import { decodeSource } from './util.js'

export interface TranscriptCue {
  index: number
  startSeconds: number
  endSeconds: number
  speaker: string | null
  text: string
}

const TIMESTAMP_RE = /(\d{1,2}:)?(\d{2}):(\d{2})[.,](\d{1,3})/
const CUE_LINE_RE = new RegExp(`^\\s*${TIMESTAMP_RE.source}\\s*-->\\s*${TIMESTAMP_RE.source}`)
// A voice span start tag carries zero or more `.class` names before the speaker annotation (WebVTT spec, "WebVTT cue voice span": `<v.first.loud Esme>`); each class starts with a literal `.` that the class body excludes, so the repetition is unambiguous.
const V_TAG_RE = /^<v(?:\.[^\s.>]+)*\s+([^>]+)>\s*(.*)$/
const NAME_PREFIX_RE = /^(\p{L}[\p{L}\p{N}_ .'-]{0,40}):\s+(.*)$/u
// WebVTT cue text and voice-span annotations carry a literal `&` or `<` only as one of six named escapes (WebVTT spec, "WebVTT cue text span": `&amp;`, `&lt;`, `&gt;`, `&lrm;`, `&rlm;`, `&nbsp;`), so an escaped form is never the author's own text and must be decoded. SRT defines no escape syntax, so the decode is applied only under a `WEBVTT` signature.
const VTT_SIGNATURE_RE = /^\uFEFF?WEBVTT/
const VTT_ESCAPE_RE = /&(amp|lt|gt|lrm|rlm|nbsp);/g
const VTT_ESCAPES: Record<string, string> = { amp: '&', lt: '<', gt: '>', lrm: '\u200E', rlm: '\u200F', nbsp: '\u00A0' }

function decodeVttEscapes(text: string): string {
  return text.replace(VTT_ESCAPE_RE, (_match, name: string) => VTT_ESCAPES[name] as string)
}

function parseTimestamp(text: string): number {
  const m = TIMESTAMP_RE.exec(text)
  if (!m) throw new Error(`invalid timestamp: ${text}`)
  const hours = m[1] !== undefined ? parseInt(m[1].replace(':', ''), 10) : 0
  const minutes = parseInt(m[2] as string, 10)
  const seconds = parseInt(m[3] as string, 10)
  const millisStr = (m[4] as string).padEnd(3, '0')
  const millis = parseInt(millisStr, 10)
  return hours * 3600 + minutes * 60 + seconds + millis / 1000
}

function extractSpeaker(text: string): { speaker: string | null; text: string } {
  const vMatch = V_TAG_RE.exec(text)
  if (vMatch) return { speaker: (vMatch[1] as string).trim(), text: (vMatch[2] as string).trim() }
  const nameMatch = NAME_PREFIX_RE.exec(text)
  if (nameMatch) return { speaker: (nameMatch[1] as string).trim(), text: (nameMatch[2] as string).trim() }
  return { speaker: null, text: text.trim() }
}

// An inline word time tag, `<00:00:00.640>`, which only automatic captions carry.
const WORD_TIME_TAG_RE = /<\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}>/

/** Replaces each `<...>` run with `replacement`. Text after the last `>` holds no tag end, so it is left out of the scan: a `<` with no `>` after it would otherwise walk to the end of the line once per `<`. */
function replaceTags(text: string, replacement: string): string {
  const end = text.lastIndexOf('>')
  return end === -1 ? text : text.slice(0, end + 1).replace(/<[^>]+>/g, replacement) + text.slice(end + 1)
}

/** A caption line as it reads: tags stripped and spaces collapsed, for comparing it with a line of the cue before. */
function plainCaptionLine(line: string): string {
  return replaceTags(line, '').replace(/\s+/g, ' ').trim()
}

export function parseTranscript(content: string): TranscriptCue[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const decode = VTT_SIGNATURE_RE.test(content) ? decodeVttEscapes : (text: string): string => text
  const cues: TranscriptCue[] = []
  const wordTimed = WORD_TIME_TAG_RE.test(content)
  let carried = new Set<string>()
  let index = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string
    if (CUE_LINE_RE.test(line)) {
      const arrowIdx = line.indexOf('-->')
      const startSeconds = parseTimestamp(line.slice(0, arrowIdx))
      const endSeconds = parseTimestamp(line.slice(arrowIdx + 3))
      i++
      const textLines: string[] = []
      // A time line ends the cue even with no blank line in front of it, so it starts the next cue.
      while (i < lines.length && (lines[i] as string).trim().length > 0 && !CUE_LINE_RE.test(lines[i] as string)) {
        textLines.push(lines[i] as string)
        i++
      }
      if (wordTimed) {
        // Automatic captions repeat the line of the cue before: drop a line only when it is carried over from the cue directly before in this file.
        const own = textLines.filter((l) => !carried.has(plainCaptionLine(l)))
        const before = textLines.length
        const current = new Set(textLines.map(plainCaptionLine))
        carried = current
        textLines.length = 0
        textLines.push(...own)
        if (before > 0 && own.length === 0) continue
      }
      // Escapes are decoded only after the tag strip, so an escaped `&lt;i&gt;` stays as the author's literal `<i>` text rather than becoming a tag the strip removes.
      const rawText = decode(replaceTags(textLines.join(' '), ' ').replace(/\s+/g, ' ').trim())
      const firstLineForSpeaker = textLines[0] ?? ''
      // Extract the speaker only once. A `<v Name>` tag on the raw first line already resolves the speaker unambiguously, so the leading-`Name:` prefix heuristic must not run a second time on rawText in that case -- it would otherwise mistake ordinary dialogue text that happens to start with "Word:" (e.g. "Bob said: hello") for a redundant speaker label and strip it.
      const vTagSpeaker = extractSpeaker(firstLineForSpeaker)
      const { speaker, text } = V_TAG_RE.test(firstLineForSpeaker)
        ? { speaker: vTagSpeaker.speaker === null ? null : decode(vTagSpeaker.speaker), text: rawText }
        : extractSpeaker(rawText)
      index++
      cues.push({ index, startSeconds, endSeconds, speaker, text })
    } else {
      i++
    }
  }
  return cues
}

export function readTranscript(filePath: string): TranscriptCue[] {
  const content = decodeSource(fs.readFileSync(filePath))
  return parseTranscript(content)
}

export function formatTimestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
}

function parseClockSpec(spec: string): number {
  const raw = spec.split(':')
  if (raw.length > 3 || raw.some((p) => !/^\d+$/.test(p))) throw new Error(`invalid time spec: ${spec} (expected HH:MM:SS, MM:SS or SS, digits only, e.g. 01:30:00)`)
  const parts = raw.map((p) => parseInt(p, 10))
  while (parts.length < 3) parts.unshift(0)
  const [h, m, s] = parts as [number, number, number]
  return h * 3600 + m * 60 + s
}

export interface TranscriptOutlineEntry {
  timestamp: string
  preview: string
}

export interface TranscriptOutline {
  speakers: Array<{ name: string; cueCount: number }>
  durationSeconds: number
  markers: TranscriptOutlineEntry[]
}

export function buildTranscriptOutline(cues: TranscriptCue[], bucketCount = 10): TranscriptOutline {
  if (cues.length === 0) return { speakers: [], durationSeconds: 0, markers: [] }

  const speakerCounts = new Map<string, number>()
  for (const cue of cues) {
    if (cue.speaker !== null) speakerCounts.set(cue.speaker, (speakerCounts.get(cue.speaker) ?? 0) + 1)
  }
  const speakers = [...speakerCounts.entries()].map(([name, cueCount]) => ({ name, cueCount }))

  // Cues are not guaranteed to be in chronological array order (multi-track exports, corrected/appended captions), so the last array element is not necessarily the one with the latest end time -- use the true max across all cues instead.
  const durationSeconds = cues.reduce((max, c) => (c.endSeconds > max ? c.endSeconds : max), 0)
  const bucketSize = durationSeconds / Math.min(bucketCount, cues.length)
  const markers: TranscriptOutlineEntry[] = []
  let nextBucketStart = 0
  // Same non-chronological-array-order concern as durationSeconds above: this loop relies on startSeconds being non-decreasing as it walks the array to advance nextBucketStart, so sort a local copy first rather than trusting cue order.
  const sortedCues = [...cues].sort((a, b) => a.startSeconds - b.startSeconds)
  for (const cue of sortedCues) {
    if (cue.startSeconds >= nextBucketStart) {
      const preview = cue.text.slice(0, 60) + (cue.text.length > 60 ? '...' : '')
      markers.push({ timestamp: formatTimestamp(cue.startSeconds), preview })
      nextBucketStart += bucketSize
      // When every cue shares the same end time (e.g. zero-duration keyframe/scene-marker cues), durationSeconds and therefore bucketSize are both 0, so nextBucketStart never advances and every cue would otherwise satisfy the >= check -- bound the marker count directly so the outline stays an outline instead of a full cue dump.
      if (markers.length >= Math.min(bucketCount, cues.length)) break
    }
  }
  return { speakers, durationSeconds, markers }
}

export interface TranscriptSliceOptions {
  speaker?: string
  fromSeconds?: number
  toSeconds?: number
  grep?: string
}

export function parseSliceOptions(opts: { speaker?: string; from?: string; to?: string; grep?: string }): TranscriptSliceOptions {
  return {
    ...(opts.speaker !== undefined ? { speaker: opts.speaker } : {}),
    ...(opts.from !== undefined ? { fromSeconds: parseClockSpec(opts.from) } : {}),
    ...(opts.to !== undefined ? { toSeconds: parseClockSpec(opts.to) } : {}),
    ...(opts.grep !== undefined ? { grep: opts.grep } : {}),
  }
}

export function sliceTranscript(cues: TranscriptCue[], opts: TranscriptSliceOptions): TranscriptCue[] {
  // Guarded, not merely compiled: see regex_guard.ts. A refused pattern throws here rather than silently matching nothing, because a --grep that quietly returns no cue reads as an empty file.
  let re: RegExp | undefined
  if (opts.grep !== undefined) {
    const guarded = compileGuardedRegex(opts.grep, 'i')
    if (!guarded.ok) throw new Error(`invalid --grep pattern: ${opts.grep} (${guarded.reason})`)
    re = guarded.re
  }
  return cues.filter((cue) => {
    if (opts.speaker !== undefined && cue.speaker?.toLowerCase() !== opts.speaker.toLowerCase()) return false
    if (opts.fromSeconds !== undefined && cue.startSeconds < opts.fromSeconds) return false
    if (opts.toSeconds !== undefined && cue.startSeconds > opts.toSeconds) return false
    if (re !== undefined && !re.test(cue.text)) return false
    return true
  })
}

export function formatCues(cues: TranscriptCue[]): string {
  return cues
    .map((cue) => `[${formatTimestamp(cue.startSeconds)}]${cue.speaker !== null ? ` ${cue.speaker}:` : ''} ${cue.text}`)
    .join('\n')
}
