/** The SerializedSession field names, parsed from src/session.ts, for the session-state guards. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { stripComments } from './reachability.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SESSION_TS = path.join(HERE, '..', '..', 'src', 'session.ts')

/** Field names of `export interface SerializedSession`, by brace-matching its source with comments stripped. */
export function serializedSessionFields(): readonly string[] {
  const raw = fs.readFileSync(SESSION_TS, 'utf8')
  const code = stripComments(raw)
  const startMatch = /export interface SerializedSession\s*\{/.exec(code)
  if (!startMatch) throw new Error('SerializedSession interface not found -- session.ts moved or was renamed')
  let depth = 1
  let i = startMatch.index + startMatch[0].length
  const bodyStart = i
  while (depth > 0 && i < code.length) {
    if (code[i] === '{') depth++
    else if (code[i] === '}') depth--
    i++
  }
  const body = code.slice(bodyStart, i - 1)
  const fieldRe = /^\s*([A-Za-z_][A-Za-z0-9_]*)\??\s*:/gm
  const fields: string[] = []
  let m: RegExpExecArray | null
  while ((m = fieldRe.exec(body)) !== null) fields.push(m[1]!)
  return fields
}
