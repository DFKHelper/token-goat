/** Narrow structural summary + single-operation extraction for `token-goat openapi-outline` / `openapi-op`, so a multi-thousand-line OpenAPI 3.x / Swagger 2.0 spec (JSON or YAML) never needs a full `Read` just to answer "what operations exist" or "what does operation X take and return". Mirrors json_query.ts's split: pure parsing/extraction/formatting here, CLI I/O (readFileText, emit/emitErr, overflow guard) in read_commands.ts. */

import * as path from 'node:path'
import { load as loadYaml } from 'js-yaml'

import { displaySafeText } from './paths.js'
import { stripBom } from './util.js'

/** The HTTP-method keys OpenAPI/Swagger recognize as operations under a path item. Any other key on a path item (`parameters`, `summary`, `$ref`, `servers`, ...) is not an operation. */
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const

/** Parses spec text as JSON or YAML. `.json` forces the JSON parser (a clear parse error beats a YAML parser silently accepting malformed JSON as a bare scalar/string). `.yaml`/`.yml` forces the YAML parser. Any other extension tries JSON first (stricter, so a JSON file with an unusual extension still gets a useful native-parser error) and falls back to YAML -- valid JSON is also valid YAML, but the reverse isn't true, so this ordering never masks a real JSON syntax error behind a YAML fallback that happens to succeed on a truncated document. */
export function parseOpenApiSpec(text: string, filePath: string): unknown {
  text = stripBom(text)
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.yaml' || ext === '.yml') return loadYaml(text)
  if (ext === '.json') return JSON.parse(text)
  try {
    return JSON.parse(text)
  } catch {
    return loadYaml(text)
  }
}

/** What the outline prints for one operation: no parameter, body or response, so listing a spec never walks a reference. `webhook` marks a row read from the 3.1 `webhooks` map, whose `path` is the webhook's name. */
export interface OpenApiOperationRow {
  method: string
  path: string
  operationId?: string
  summary?: string
  tags?: string[]
  webhook?: true
}

export interface OpenApiOperation extends OpenApiOperationRow {
  description?: string
  parameters: unknown[]
  requestBody?: unknown
  responses: Record<string, unknown>
}

/** Merges path-level `parameters` (shared across every method on a path item, per the OpenAPI spec) ahead of an operation's own `parameters`. Per the spec, "a unique parameter is defined by a combination of a name and location" and an operation-level parameter with the same name+location as a path-level one overrides it rather than adding a second entry -- so this dedupes on (name, in), keeping the operation-level definition when both are present. A parameter missing a string `name` or `in` can't be deduped against anything and is always kept as-is (mirrors the shape of a malformed-but-present parameter object elsewhere in this module, which degrades gracefully rather than throwing). */
function mergeParameters(pathLevelParams: unknown[], ownParams: unknown[], root: unknown): unknown[] {
  const keyOf = (written: unknown): string | null => {
    // A reference is read through to the parameter it names, so a shared `$ref` and an operation's own `$ref` (or written-out parameter) of the same name and location are told apart by what they say, not by how they are spelled.
    const p = walkLocalRefs(root, written).node
    if (typeof p !== 'object' || p === null) return null
    const rec = p as Record<string, unknown>
    return typeof rec['name'] === 'string' && typeof rec['in'] === 'string' ? `${rec['in']}\x00${rec['name']}` : null
  }
  const ownKeys = new Set(ownParams.map(keyOf).filter((k): k is string => k !== null))
  const inheritedParams = pathLevelParams.filter((p) => {
    const key = keyOf(p)
    return key === null || !ownKeys.has(key)
  })
  return [...inheritedParams, ...ownParams]
}

/** Flattens `spec.paths` into one entry per (path, method) operation, sorted by path then method so the outline reads the same regardless of the spec author's own key order. Path-level `parameters` (shared across every method on that path item, per the OpenAPI spec) are merged ahead of each operation's own `parameters` (see {@link mergeParameters}) so a caller sees the full applicable parameter set without re-deriving the merge themselves. Malformed input (no object, no `paths`, a non-object path item) degrades to an empty list rather than throwing -- "0 operations found" is a more useful signal than a crash for a spec that parsed but isn't shaped like OpenAPI. */
/** Follows a chain of same-file `$ref` objects from `node` to the first node that is not one. `node` is null for a reference that points nowhere or round to itself or another one already seen; `external` is the reference when the chain leaves for another file. */
function walkLocalRefs(root: unknown, node: unknown): { node: unknown; external: string | null } {
  const seen = new Set<string>()
  let cur = node
  while (typeof cur === 'object' && cur !== null && typeof (cur as Record<string, unknown>)['$ref'] === 'string') {
    const ref = (cur as Record<string, unknown>)['$ref'] as string
    if (!ref.startsWith('#/')) return { node: null, external: ref }
    if (seen.has(ref)) return { node: null, external: null }
    seen.add(ref)
    cur = resolveJsonPointer(root, ref)
  }
  return { node: cur, external: null }
}

/** Resolve one `#/a/b/c` JSON pointer against the root document; null if any segment is missing. */
function resolveJsonPointer(root: unknown, ref: string): unknown {
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cur: unknown = root
  for (const part of parts) {
    if (typeof cur !== 'object' || cur === null) return null
    cur = (cur as Record<string, unknown>)[part]
    if (cur === undefined) return null
  }
  return cur
}

// limit: 1000 $ref expansions per operation revisit-when: a real spec needs more than 1000 in one operation
const MAX_REF_EXPANSIONS = 1000

/** How far one expansion may go: `left` references in all, and, when `maxDepth` is set, references nested no deeper than that (a reference past it stays as written and sets `cutByDepth`); `cutByBudget` is set when `left` ran out. */
interface ExpansionBudget {
  left: number
  maxDepth?: number
  cutByDepth?: boolean
  cutByBudget?: boolean
}

/** Replace internal `$ref` pointers with the schema they point at, so `openapi-op` shows the actual request/response shape instead of a bare `{"$ref": "#/components/schemas/Pet"}` the caller then has to chase by hand. Only local (`#/…`) refs are followed — an external or URL ref is left untouched, since fetching it would be an unbounded, network-touching operation. A ref already on the current resolution path is left as-is to break recursive-schema cycles. */
function dereferenceLocalRefs(node: unknown, root: unknown, seen: ReadonlySet<string>, budget: ExpansionBudget): unknown {
  if (Array.isArray(node)) return node.map((item) => dereferenceLocalRefs(item, root, seen, budget))
  if (typeof node !== 'object' || node === null) return node
  const rec = node as Record<string, unknown>
  const ref = rec['$ref']
  if (typeof ref === 'string' && ref.startsWith('#/')) {
    if (seen.has(ref)) return node
    const target = resolveJsonPointer(root, ref)
    if (target === undefined || target === null) return node
    if (budget.maxDepth !== undefined && seen.size >= budget.maxDepth) {
      budget.cutByDepth = true
      return node
    }
    if (budget.left <= 0) {
      budget.cutByBudget = true
      return { ...rec, 'x-token-goat-cut': 'expansion limit reached; this $ref is not expanded' }
    }
    budget.left -= 1
    return dereferenceLocalRefs(target, root, new Set([...seen, ref]), budget)
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rec)) {
    out[key] = dereferenceLocalRefs(value, root, seen, budget)
  }
  return out
}

/** One operation as the spec spells it: its outline row, the raw operation object and the parameters its path item shares. */
interface OperationSource {
  row: OpenApiOperationRow
  op: Record<string, unknown>
  pathLevelParams: unknown[]
}

/** The keys a Swagger 2 parameter spells its own type with (an OpenAPI 3 parameter holds them inside `schema`). */
const PARAMETER_TYPE_KEYS = ['type', 'format', 'items', 'collectionFormat', 'enum', 'default', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'uniqueItems'] as const

/** The `paths` operations and then the 3.1 `webhooks` operations of a document, as written, in path-then-method order. No reference is read: this is all an outline needs. A webhook's `path` is the name it has under `webhooks`. Malformed input (no object, no `paths` or `webhooks`, a non-object path item) degrades to an empty list rather than throwing -- "0 operations found" is a more useful signal than a crash for a spec that parsed but isn't shaped like OpenAPI. */
function collectOperations(spec: unknown): OperationSource[] {
  if (typeof spec !== 'object' || spec === null) return []
  const doc = spec as Record<string, unknown>
  const sources: OperationSource[] = []
  for (const [section, webhook] of [['paths', false], ['webhooks', true]] as const) {
    const items = doc[section]
    if (typeof items !== 'object' || items === null) continue
    for (const [route, pathItemRaw] of Object.entries(items as Record<string, unknown>)) {
      const resolvedItem = walkLocalRefs(doc, pathItemRaw).node
      if (typeof resolvedItem !== 'object' || resolvedItem === null) continue
      const pathItem = resolvedItem as Record<string, unknown>
      const pathLevelParams = Array.isArray(pathItem['parameters']) ? pathItem['parameters'] : []

      for (const method of HTTP_METHODS) {
        const opRaw = pathItem[method]
        if (typeof opRaw !== 'object' || opRaw === null) continue
        const op = opRaw as Record<string, unknown>
        const tags = Array.isArray(op['tags']) ? op['tags'].filter((t): t is string => typeof t === 'string') : undefined
        sources.push({
          row: {
            method: method.toUpperCase(),
            path: route,
            ...(typeof op['operationId'] === 'string' ? { operationId: op['operationId'] } : {}),
            ...(typeof op['summary'] === 'string' ? { summary: op['summary'] } : {}),
            ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
            ...(webhook ? { webhook: true as const } : {}),
          },
          op,
          pathLevelParams,
        })
      }
    }
  }

  // Ordinal (not locale-aware) sort -- an unlocaled localeCompare() orders differently across Node's small-icu vs full-icu builds and different system default locales, which would make the operation listing order nondeterministic across machines/CI runners. Paths come before webhooks.
  const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  sources.sort((a, b) => Number(a.row.webhook === true) - Number(b.row.webhook === true) || ordinal(a.row.path, b.row.path) || ordinal(a.row.method, b.row.method))
  return sources
}

/** Every operation of a spec as the outline prints it, with no reference expanded and no parameter, body or response read. */
export function listOperations(spec: unknown): OpenApiOperationRow[] {
  return collectOperations(spec).map((s) => s.row)
}

/** The whole operation of `src`, its parameters, body and responses passed through `expand`. Path-level `parameters` (shared across every method on that path item, per the OpenAPI spec) are merged ahead of the operation's own (see {@link mergeParameters}). */
function buildOperation(src: OperationSource, root: unknown, expand: (node: unknown) => unknown): OpenApiOperation {
  const { row, op, pathLevelParams } = src
  const ownParams = Array.isArray(op['parameters']) ? op['parameters'] : []
  return {
    ...row,
    ...(typeof op['description'] === 'string' ? { description: op['description'] } : {}),
    parameters: expand(mergeParameters(pathLevelParams, ownParams, root)) as unknown[],
    ...(op['requestBody'] !== undefined ? { requestBody: expand(op['requestBody']) } : {}),
    responses: typeof op['responses'] === 'object' && op['responses'] !== null ? (expand(op['responses']) as Record<string, unknown>) : {},
  }
}

/** The source of the operation an outline row names; the row came from the same spec, so a miss means the spec changed between the two calls. */
function sourceOf(spec: unknown, row: OpenApiOperationRow): OperationSource | undefined {
  return collectOperations(spec).find((s) => s.row.method === row.method && s.row.path === row.path && s.row.webhook === row.webhook)
}

/** The one operation an outline row names, in full, with up to {@link MAX_REF_EXPANSIONS} references expanded. Only this operation's references are read. */
export function openOperation(spec: unknown, row: OpenApiOperationRow): OpenApiOperation | undefined {
  const src = sourceOf(spec, row)
  if (src === undefined) return undefined
  const budget = { left: MAX_REF_EXPANSIONS }
  return buildOperation(src, spec, (node) => dereferenceLocalRefs(node, spec, new Set(), budget))
}

/** One operation opened as far as `fits` allows. References are expanded one level at a time (the references of the operation, then those inside what they pointed at, and so on) and the deepest expansion that `fits` accepts is kept, so every response code, parameter and body of the operation stays listed and a reference that does not fit stays as its name. The unexpanded local references that could still be opened are returned in `unexpanded`, each once. Level 0 (nothing expanded) is always kept, whether or not it fits. Only this operation's references are read. */
export function openOperationToFit(spec: unknown, row: OpenApiOperationRow, fits: (op: OpenApiOperation, unexpanded: string[]) => boolean): { op: OpenApiOperation; unexpanded: string[] } | undefined {
  const src = sourceOf(spec, row)
  if (src === undefined) return undefined
  const attempt = (maxDepth: number): { op: OpenApiOperation; unexpanded: string[]; budget: ExpansionBudget } => {
    const budget: ExpansionBudget = { left: MAX_REF_EXPANSIONS, maxDepth }
    const op = buildOperation(src, spec, (node) => dereferenceLocalRefs(node, spec, new Set(), budget))
    return { op, unexpanded: [...new Set(openRefs(op, spec))], budget }
  }
  let best = attempt(0)
  for (let depth = 1; best.budget.cutByDepth === true; depth++) {
    const next = attempt(depth)
    if (next.budget.cutByBudget === true || !fits(next.op, next.unexpanded)) break
    best = next
  }
  return { op: best.op, unexpanded: best.unexpanded }
}

/** The local references still written in `node` that point at something, in the order they appear. A cut marker's reference counts too, since the target exists. */
function openRefs(node: unknown, root: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) openRefs(item, root, out)
    return out
  }
  if (typeof node !== 'object' || node === null) return out
  const rec = node as Record<string, unknown>
  const ref = rec['$ref']
  if (typeof ref === 'string' && ref.startsWith('#/')) {
    const target = resolveJsonPointer(root, ref)
    if (target !== undefined && target !== null) out.push(ref)
    return out
  }
  for (const value of Object.values(rec)) openRefs(value, root, out)
  return out
}

/** Every operation of a spec in full, each with up to {@link MAX_REF_EXPANSIONS} references expanded. The commands do not use it (an outline lists rows and `openapi-op` opens one operation); it is the whole-document form for a caller that wants every operation at once. */
export function extractOperations(spec: unknown): OpenApiOperation[] {
  return collectOperations(spec).map((src) => {
    const budget = { left: MAX_REF_EXPANSIONS }
    return buildOperation(src, spec, (node) => dereferenceLocalRefs(node, spec, new Set(), budget))
  })
}

/** The path items that point to another file: how many, and the first reference as written. */
export function externalPathItemRefs(spec: unknown): { count: number; first?: string } {
  if (typeof spec !== 'object' || spec === null) return { count: 0 }
  const doc = spec as Record<string, unknown>
  let count = 0
  let first: string | undefined
  for (const section of ['paths', 'webhooks']) {
    const items = doc[section]
    if (typeof items !== 'object' || items === null) continue
    for (const item of Object.values(items as Record<string, unknown>)) {
      const { external } = walkLocalRefs(doc, item)
      if (external === null) continue
      count++
      first ??= external
    }
  }
  return first === undefined ? { count } : { count, first }
}

/** Compact "method path [operationId] - summary (tags)" listing, one line per operation. */
export function formatOpenApiOutline(operations: readonly OpenApiOperationRow[]): string {
  if (operations.length === 0) return '(no operations found)'
  return operations
    .map((op) => {
      const parts = [op.method.padEnd(6), displaySafeText(op.path)]
      if (op.operationId !== undefined) parts.push(`[${displaySafeText(op.operationId)}]`)
      if (op.summary !== undefined) parts.push(`- ${displaySafeText(op.summary)}`)
      if (op.tags !== undefined && op.tags.length > 0) parts.push(`(${op.tags.map(displaySafeText).join(', ')})`)
      if (op.webhook === true) parts.push('(webhook)')
      return parts.join('  ')
    })
    .join('\n')
}

/** Resolves an `openapi-op` lookup key to exactly one operation. Tries an exact `operationId` match first (the more specific, unambiguous identifier when present), then falls back to a `METHOD /path` match (method matched case-insensitively, path matched exactly) -- mirroring `read`/`symbol`'s exact-then-fallback resolution shape elsewhere in this codebase. Returns `undefined` on no match; the caller is responsible for a "not found" + did-you-mean message. */
export function findOperation<T extends OpenApiOperationRow>(operations: readonly T[], key: string): T | undefined {
  const trimmed = key.trim()
  const byId = operations.find((op) => op.operationId === trimmed)
  if (byId !== undefined) return byId

  const m = /^(\S+)\s+(\S+)$/.exec(trimmed)
  if (m === null) return undefined
  const method = (m[1] as string).toUpperCase()
  const opPath = m[2] as string
  return operations.find((op) => op.method === method && op.path === opPath)
}

/** Display label for a not-found "did you mean" suggestion list: prefers `operationId` (with the method+path alongside for context) and falls back to `METHOD path` when no operationId exists. */
export function operationLabel(op: OpenApiOperationRow): string {
  // Operation ids and paths are written by whoever authored the spec being read.
  return op.operationId !== undefined
    ? `${displaySafeText(op.operationId)}  (${displaySafeText(op.method)} ${displaySafeText(op.path)})`
    : `${displaySafeText(op.method)} ${displaySafeText(op.path)}`
}

function indentedJson(value: unknown, indent: string): string {
  return JSON.stringify(value, null, 2)
    .split('\n')
    .map((line) => indent + line)
    .join('\n')
}

/** Full detail for one operation: summary/description/tags, every parameter (name, location, required, description, schema), the request body schema, and the response schema per status code -- everything `openapi-op` promises instead of the compact `openapi-outline` listing. */
export function formatOperationDetail(op: OpenApiOperation, note?: string): string {
  const lines: string[] = [`${displaySafeText(op.method)} ${displaySafeText(op.path)}`]
  if (op.operationId !== undefined) lines.push(`operationId: ${displaySafeText(op.operationId)}`)
  if (op.summary !== undefined) lines.push(`summary: ${displaySafeText(op.summary)}`)
  if (op.description !== undefined) lines.push(`description: ${displaySafeText(op.description)}`)
  if (op.tags !== undefined && op.tags.length > 0) lines.push(`tags: ${op.tags.map(displaySafeText).join(', ')}`)
  if (note !== undefined) lines.push(note)

  if (op.parameters.length > 0) {
    lines.push('', 'parameters:')
    for (const paramRaw of op.parameters) {
      if (typeof paramRaw !== 'object' || paramRaw === null) continue
      const param = paramRaw as Record<string, unknown>
      if (typeof param['$ref'] === 'string' && typeof param['name'] !== 'string') {
        lines.push(`  $ref ${displaySafeText(param['$ref'])}`)
        continue
      }
      const name = typeof param['name'] === 'string' ? param['name'] : '(unnamed)'
      const location = typeof param['in'] === 'string' ? param['in'] : '?'
      const required = param['required'] === true ? ' required' : ''
      const description = typeof param['description'] === 'string' ? ` - ${param['description']}` : ''
      lines.push(`  ${displaySafeText(name)} (${displaySafeText(location)})${required}${displaySafeText(description)}`)
      const typed: Record<string, unknown> = {}
      for (const key of PARAMETER_TYPE_KEYS) if (param[key] !== undefined) typed[key] = param[key]
      if (Object.keys(typed).length > 0) lines.push(indentedJson(typed, '    '))
      if (param['schema'] !== undefined) lines.push(indentedJson(param['schema'], '    '))
    }
  }

  if (op.requestBody !== undefined) {
    lines.push('', 'requestBody:')
    lines.push(indentedJson(op.requestBody, '  '))
  }

  const responseEntries = Object.entries(op.responses)
  if (responseEntries.length > 0) {
    lines.push('', 'responses:')
    for (const [status, body] of responseEntries) {
      lines.push(`  ${status}:`)
      lines.push(indentedJson(body, '    '))
    }
  }

  return lines.join('\n')
}
