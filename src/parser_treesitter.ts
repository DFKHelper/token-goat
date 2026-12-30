/** Tree-sitter symbol extractors for typed and compiled languages (TS/JS, Python, Go, Rust, Ruby, Java, C/C++). */

import { precedingDocComment, type DocCommentStyle } from './doc_comment.js'
import type {
  TsNode,
  TsSignatureInfo,
  TsTypeDefinition,
  TsTypeDefinitionKind,
  TsTypeImportBinding,
} from './parser_ts_types.js'
import type { SymbolEntry } from './parser_types.js'
import { fanOutElidesBodies } from './constants.js'
// TS/JS node types that name a top-level or nested definition, mapped to the `kind` stored in the index.
const TSJS_KIND_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['function_declaration', 'function'],
  ['generator_function_declaration', 'function'],
  ['class_declaration', 'class'],
  ['abstract_class_declaration', 'class'],
  ['method_definition', 'method'],
  ['interface_declaration', 'interface'],
  ['type_alias_declaration', 'type'],
  ['enum_declaration', 'enum'],
  // Interface members and abstract methods are distinct node types from concrete method_definition.
  ['method_signature', 'method'],
  ['property_signature', 'var'],
  ['abstract_method_signature', 'method'],
  // Ambient function declarations in .d.ts files parse as function_signature.
  ['function_signature', 'function'],
  // `namespace Foo { ... }` (and the legacy `module Foo { ... }` synonym) parses as `internal_module`; `declare module "some-string" { ... }` (an ambient module declaration, common in .d.ts files) parses as `module` -- a distinct node type from either. Neither had a kind-map entry, so the namespace/module declaration itself was silently invisible to `symbol`/`outline`/`skeleton`/`read`, even though everything nested inside it still indexed fine (the walk recurses into every node's children regardless of the parent's kind-map membership) -- the same container-drop shape already fixed for C++ `namespace_definition` and Rust `mod_item`. Both node types expose their name on the standard `name` field (an identifier, nested_identifier, or string), so `nodeName` resolves it without special-casing.
  ['internal_module', 'namespace'],
  ['module', 'namespace'],
])

const TSJS_TYPE_DEFINITION_TYPES: ReadonlyMap<string, TsTypeDefinitionKind> = new Map([
  ['interface_declaration', 'interface'],
  ['type_alias_declaration', 'type'],
  ['class_declaration', 'class'],
  ['abstract_class_declaration', 'class'],
  ['enum_declaration', 'enum'],
])

const TSJS_SIGNATURE_TYPES: ReadonlySet<string> = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_signature',
  'method_definition',
  'method_signature',
  'abstract_method_signature',
  'arrow_function',
  'function_expression',
])

/** TS/JS node types that name a member of a type rather than a value. tree-sitter uses the same node types for an interface's members and for the members of an anonymous type literal written inline, so {@link isNamedTypeMember} decides which of the two a given node is. */
const TSJS_TYPE_MEMBER_TYPES: ReadonlySet<string> = new Set(['property_signature', 'method_signature'])

/** Type nodes that wrap a type without changing whose type it is. A literal inside any chain of these still belongs to whatever declaration the chain ends at, so {@link isNamedTypeMember} climbs through them: `type A = ({ x } | { y })[]` declares `x` and `y` just as `type A = { x }` declares `x`. Anything not listed stops the climb, so an unfamiliar wrapper denies rather than silently admitting a literal from an annotation or expression position. */
const TSJS_TYPE_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'parenthesized_type',
  'union_type',
  'intersection_type',
  'array_type',
  'readonly_type',
  'tuple_type',
  'optional_type',
  'rest_type',
  'generic_type',
  'type_arguments',
])

/** Is this type member declared by something -- an `interface` body, a class body, or a `type X = ...` alias -- rather than by an anonymous type literal written inline? The `property_signature`/`method_signature` kind-map entries above exist so interface members are visible to the index, which is right: `I.field` is a definition someone looks up. But tree-sitter emits those same node types for every inline object type -- a return annotation `function f(): { q: string }`, a parameter type, a cast `x as { g: string }[]`, a typed const -- and each member was indexed as a top-level `var`. Those are not definitions. Nothing declares them, `symbol` resolves them to a spot inside someone else's signature, and because the doc comment lookup walks up from the member's own line they inherit the enclosing function's docstring, so the entry shows another symbol's documentation. In this repository that was 1438 phantom symbols against 1755 real ones, 431 of them from `cli.ts` alone. `class_body` is a keep: an overload signature (`foo(x: string): void` above its implementation) and a method on a `declare class` both parse as `method_signature`, and both are declared members. A class *property* never reaches here -- it parses as `public_field_definition`, not a signature. */
function isNamedTypeMember(node: TsNode): boolean {
  const parent = node.parent
  if (parent === null) return false
  if (parent.type === 'interface_body' || parent.type === 'class_body') return true
  if (parent.type !== 'object_type') return false
  let owner = parent.parent
  while (owner !== null && TSJS_TYPE_WRAPPER_TYPES.has(owner.type)) owner = owner.parent
  return owner !== null && owner.type === 'type_alias_declaration'
}

// TS/JS class-member decorators (`@Override`, `@Input()`, ...) are wrapped as a `decorator` field on `public_field_definition`/`field_definition` itself, but tree-sitter-typescript parses a decorator on a `method_definition` as a standalone `decorator` sibling immediately preceding it inside `class_body`, not as a field of the method node -- the same sibling-not-wrapper gap fixed for Rust `attribute_item`s and Python's `decorated_definition`. Left unhandled, a decorated method's tree-sitter range starts at its modifiers/name, silently dropping the `@decorator` line(s) above it from `read`/`skeleton` output. Walk backward through contiguous leading `decorator` siblings (stacked decorators are legal, e.g. `@Log() @Cache method() {}`) so the emitted range includes them.
function leadingTsDecorators(node: TsNode): TsNode[] {
  const decorators: TsNode[] = []
  let cur = node.previousNamedSibling
  while (cur !== null && cur.type === 'decorator') {
    decorators.unshift(cur)
    cur = cur.previousNamedSibling
  }
  return decorators
}

function nodeName(node: TsNode): string | null {
  const named = node.childForFieldName('name')
  if (named !== null) return named.text
  return null
}

// `lines`/`style` are optional so a future extractor with no doc-comment support wired yet can keep calling makeSymbol exactly as before and get `docstring: ''`, matching every extractor's behavior prior to this change. Declaration nodes whose single spec/declarator child is the node a symbol is built from. Widening from the spec to its declaration is what puts `const`, `let`, `var` and Go's `var`/`const`/`type` back on the front of a stored body.
const SPEC_DECLARATION_OWNER = new Map<string, ReadonlySet<string>>([
  ['variable_declarator', new Set(['lexical_declaration', 'variable_declaration'])],
  ['var_spec', new Set(['var_declaration'])],
  ['const_spec', new Set(['const_declaration'])],
  ['type_spec', new Set(['type_declaration'])],
])

// Nodes that wrap exactly one declaration and contribute only a keyword prefix to it.
const PREFIX_WRAPPER_TYPES: ReadonlySet<string> = new Set(['export_statement', 'ambient_declaration'])

// A tree-sitter node often starts partway into its own first line. `export const x = 1` builds its symbol from the `variable_declarator`, which starts at `x`, while lineStart comes from that node's row and so names the whole line. The stored body and the stored span then disagree about where the symbol begins: `read "file::symbol"` prints a header taken from the span and text taken from the body, so it serves text the file does not contain at those lines, with `export`, `const`, `let` or `declare` missing from the front. Widening the node to the declaration that owns it puts the two back in step.
//
// Widening stops at a declaration holding more than one declarator. `const a = 1, b = 2` would otherwise give both symbols the whole declaration, and a minified bundle can put hundreds of them on a single line -- the quadratic blow-up tests/index_amplification_guard exists to catch. Those keep the narrow declarator body, which is the honest thing to store for a line that genuinely holds many symbols.
export function widenToDeclaration(node: TsNode): TsNode {
  let widened = node
  const owner = SPEC_DECLARATION_OWNER.get(widened.type)
  if (owner !== undefined) {
    const decl = widened.parent
    if (decl === null || !owner.has(decl.type)) return widened
    // Only when this declaration holds exactly one spec, and holds it on its own opening row. `const a = 1, b = 2` and Go's grouped `var ( p = 1\n q = 2 )` both put several symbols in one declaration; giving each of them the whole thing is the quadratic storage blow-up tests/index_amplification_guard.test.ts exists to catch.
    if (specCount(decl, widened.type) !== 1) return widened
    if (decl.startPosition.row !== widened.startPosition.row) return widened
    widened = decl
  }
  // Walk out through the wrappers that add only a keyword prefix. `declare const x` nests the declaration inside an ambient_declaration, and `export declare const x` nests that inside an export_statement in turn, so a single step would still leave `declare` (or `export declare`) off the front. No row guard: `export default` may sit on its own line above the function it exports, and that line belongs to the symbol. These wrappers add no fan-out -- each holds exactly one declaration -- so widening through them adds the prefix once per symbol and cannot amplify storage.
  for (;;) {
    const parent = widened.parent
    if (parent === null || !PREFIX_WRAPPER_TYPES.has(parent.type)) return widened
    widened = parent
  }
}

// Children of a declaration counted by type, remembered per declaration node so one declaration with thousands of names reads its child list once. The native binding hands back the same node object for the same node, and the entry lives only as long as the tree does.
const SPEC_COUNTS_BY_DECLARATION = new WeakMap<TsNode, Map<string, number>>()

function specCount(decl: TsNode, type: string): number {
  let counts = SPEC_COUNTS_BY_DECLARATION.get(decl)
  if (counts === undefined) {
    counts = new Map()
    for (const c of decl.namedChildren) counts.set(c.type, (counts.get(c.type) ?? 0) + 1)
    SPEC_COUNTS_BY_DECLARATION.set(decl, counts)
  }
  return counts.get(type) ?? 0
}

function makeSymbol(
  filePath: string,
  name: string,
  kind: string,
  node: TsNode,
  lines?: readonly string[],
  style?: DocCommentStyle,
  original?: string,
): SymbolEntry {
  const ranged = widenToDeclaration(node)
  const lineStart = ranged.startPosition.row + 1
  return {
    filePath,
    name,
    kind,
    lineStart,
    lineEnd: ranged.endPosition.row + 1,
    // A tree read from a blanked copy of the file cuts its body from the original text at the same offsets.
    body: original !== undefined && ranged.startIndex !== undefined && ranged.endIndex !== undefined ? original.slice(ranged.startIndex, ranged.endIndex) : ranged.text,
    docstring:
      lines !== undefined && style !== undefined ? precedingDocComment(lines, lineStart, style) : '',
      parent: '',
  }
}


// Collect the bound local identifiers from a destructuring pattern node (object_pattern / array_pattern, including nested patterns, rest elements, defaults, and renames). A renamed key (`{ a: b }`) binds the value `b`; the key `a` is a property_identifier and is intentionally skipped.
function collectPatternBindings(node: TsNode): string[] {
  const names: string[] = []
  const walk = (n: TsNode): void => {
    if (n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern') {
      if (n.text !== '') names.push(n.text)
      return
    }
    // A default binds only its left side. The right side (`{ a = fallback }`, `[a = mk()]`) is an ordinary expression, so every identifier in it is a reference to something declared elsewhere, not a new binding.
    if (n.type === 'assignment_pattern' || n.type === 'object_assignment_pattern') {
      const left = n.childForFieldName('left')
      if (left !== null) walk(left)
      return
    }
    // `{ key: value }` binds only the value; a computed key (`{ [k]: v }`) reads `k`.
    if (n.type === 'pair_pattern') {
      const value = n.childForFieldName('value')
      if (value !== null) walk(value)
      return
    }
    for (const child of n.namedChildren) walk(child)
  }
  walk(node)
  return names
}

/** Node types whose bodies introduce a new function scope — declarations nested inside these are locals, excluded from the document-symbol index. */
const TSJS_FN_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'function_declaration', 'function_expression', 'arrow_function',
  'method_definition', 'generator_function', 'generator_function_declaration',
])

function typeParameterNames(node: TsNode): string[] {
  const parameters = node.childForFieldName('type_parameters')
  if (parameters === null) return []
  return parameters.namedChildren.flatMap((parameter) => {
    const name = parameter.childForFieldName('name')
    return name === null ? [] : [name.text]
  })
}

function collectTsTypeReferences(
  node: TsNode,
  declarationName: TsNode | null = null,
  inheritedTypeParameters: ReadonlySet<string> = new Set(),
): string[] {
  const references = new Set<string>()
  const visit = (current: TsNode, inheritedTypeParameters: ReadonlySet<string>): void => {
    let typeParameters = inheritedTypeParameters
    const parameters =
      current.type === 'type_parameters' ? current : current.childForFieldName('type_parameters')
    if (parameters !== null) {
      const names = parameters.namedChildren.flatMap((parameter) => {
        const name = parameter.childForFieldName('name')
        return name === null ? [] : [name.text]
      })
      if (names.length > 0) typeParameters = new Set([...inheritedTypeParameters, ...names])
    }

    if (current.type === 'nested_type_identifier') {
      const name = current.text.replace(/\s+/g, '')
      if (name !== '') references.add(name)
      return
    }
    if (current.type === 'type_identifier') {
      if (current !== declarationName && !typeParameters.has(current.text)) references.add(current.text)
      return
    }

    const name = current.childForFieldName('name')
    for (const child of current.namedChildren) {
      if (child === declarationName) continue
      if ((current.type === 'type_parameter' || current.type === 'infer_type') && child === name) continue
      visit(child, typeParameters)
    }
  }
  visit(node, inheritedTypeParameters)
  return [...references]
}

function collectParameterTypeReferences(
  parameters: TsNode,
  inheritedTypeParameters: ReadonlySet<string>,
): string[] {
  const references = new Set<string>()
  const visit = (node: TsNode): void => {
    if (node.type === 'type_annotation') {
      for (const reference of collectTsTypeReferences(node, null, inheritedTypeParameters)) references.add(reference)
      return
    }
    for (const child of node.namedChildren) visit(child)
  }
  visit(parameters)
  return [...references]
}

function signatureTypeReferences(
  node: TsNode,
  owner: TsNode = node,
  inheritedTypeParameters: ReadonlySet<string> = new Set(),
): string[] {
  const references = new Set<string>()
  const scopedTypeParameters = new Set([...inheritedTypeParameters, ...typeParameterNames(node)])
  const typeParameters = node.childForFieldName('type_parameters')
  if (typeParameters !== null) {
    for (const reference of collectTsTypeReferences(typeParameters, null, scopedTypeParameters)) references.add(reference)
  }
  const parameters = node.childForFieldName('parameters')
  if (parameters !== null) {
    for (const reference of collectParameterTypeReferences(parameters, scopedTypeParameters)) references.add(reference)
  }
  for (const field of ['return_type', 'type']) {
    const typeNode = node.childForFieldName(field)
    if (typeNode !== null) {
      for (const reference of collectTsTypeReferences(typeNode, null, scopedTypeParameters)) references.add(reference)
    }
  }
  if (owner !== node) {
    const ownerType = owner.childForFieldName('type')
    if (ownerType !== null) {
      for (const reference of collectTsTypeReferences(ownerType, null, scopedTypeParameters)) references.add(reference)
    }
  }
  return [...references]
}

function typeDefinitionReferences(node: TsNode): string[] {
  if (node.type !== 'class_declaration' && node.type !== 'abstract_class_declaration') {
    return collectTsTypeReferences(node, node.childForFieldName('name'))
  }

  const references = new Set<string>()
  const classTypeParameters = new Set(typeParameterNames(node))
  const typeParameters = node.childForFieldName('type_parameters')
  if (typeParameters !== null) {
    for (const reference of collectTsTypeReferences(typeParameters, null, classTypeParameters)) references.add(reference)
  }
  for (const child of node.namedChildren) {
    if (child.type === 'class_heritage') {
      for (const reference of collectTsTypeReferences(child, null, classTypeParameters)) references.add(reference)
    } else if (child.type === 'class_body' || child.type === 'class_implements_clause') {
      for (const member of child.namedChildren) {
        if (TSJS_SIGNATURE_TYPES.has(member.type)) {
          for (const reference of signatureTypeReferences(member, member, classTypeParameters)) references.add(reference)
        } else if (member.type === 'public_field_definition') {
          const typeNode = member.childForFieldName('type')
          if (typeNode !== null) {
            for (const reference of collectTsTypeReferences(typeNode, null, classTypeParameters)) references.add(reference)
          }
        }
      }
    }
  }
  return [...references]
}

function declarationText(node: TsNode): string {
  return widenToDeclaration(node).text
}

function typeImportSpecifier(node: TsNode): string {
  const text = node.text
  return text.length >= 2 ? text.slice(1, -1).replace(/\\(['"\\])/g, '$1') : text
}

/** Collect named TypeScript declarations and the type names they depend on. */
export function extractTsTypeDefinitions(root: TsNode, filePath: string): TsTypeDefinition[] {
  const definitions: TsTypeDefinition[] = []
  const visit = (node: TsNode): void => {
    const kind = TSJS_TYPE_DEFINITION_TYPES.get(node.type)
    if (kind !== undefined) {
      const name = node.childForFieldName('name')
      if (name !== null && name.text !== '') {
        const source = declarationText(node)
        const prefix = source.trimStart()
        const parameters = node.childForFieldName('type_parameters')
        const defaultExport = /^export\s+default\b/.test(prefix)
        definitions.push({
          name: name.text,
          kind,
          filePath,
          source,
          references: typeDefinitionReferences(node),
          exported: /^(?:export\b|declare\s+export\b)/.test(prefix) && !defaultExport,
          defaultExport,
          typeParameters: parameters?.text ?? '',
          typeParameterNames: typeParameterNames(node),
        })
      }
    }
    for (const child of node.namedChildren) visit(child)
  }
  visit(root)
  return definitions
}

/** Collect ES module imports so type names can be resolved across parsed files. */
export function extractTsTypeImports(root: TsNode, filePath: string): TsTypeImportBinding[] {
  const imports: TsTypeImportBinding[] = []
  const visit = (node: TsNode): void => {
    if (node.type === 'import_statement') {
      const source = node.childForFieldName('source')
      const clause = node.namedChildren.find((child) => child.type === 'import_clause') ?? null
      if (source !== null && clause !== null) {
        const moduleSpecifier = typeImportSpecifier(source)
        for (const child of clause.namedChildren) {
          if (child.type === 'identifier') {
            imports.push({ filePath, moduleSpecifier, localName: child.text, importedName: 'default', namespace: false })
          } else if (child.type === 'namespace_import') {
            const name = child.childForFieldName('name') ?? child.namedChildren[0]
            if (name !== undefined) {
              imports.push({ filePath, moduleSpecifier, localName: name.text, importedName: '*', namespace: true })
            }
          } else if (child.type === 'named_imports') {
            for (const specifier of child.namedChildren) {
              if (specifier.type !== 'import_specifier') continue
              const imported = specifier.childForFieldName('name')
              const alias = specifier.childForFieldName('alias')
              if (imported !== null) {
                imports.push({
                  filePath,
                  moduleSpecifier,
                  localName: alias?.text ?? imported.text,
                  importedName: imported.text,
                  namespace: false,
                })
              }
            }
          }
        }
      }
    }
    for (const child of node.namedChildren) visit(child)
  }
  visit(root)
  return imports
}

function signatureOwner(node: TsNode): TsNode {
  if (node.type !== 'arrow_function' && node.type !== 'function_expression') return node
  let parent = node.parent
  while (parent !== null && (parent.type === 'parenthesized_expression' || parent.type === 'as_expression')) {
    parent = parent.parent
  }
  return parent?.type === 'variable_declarator' || parent?.type === 'public_field_definition' ? parent : node
}

function signatureName(node: TsNode, owner: TsNode): string | null {
  if (owner !== node) {
    const ownerName = nodeName(owner)
    if (ownerName !== null) return ownerName
  }
  return nodeName(node)
}

function enclosingTypeName(node: TsNode): string | null {
  let parent = node.parent
  while (parent !== null) {
    if (
      parent.type === 'class_declaration' ||
      parent.type === 'abstract_class_declaration' ||
      parent.type === 'interface_declaration' ||
      parent.type === 'type_alias_declaration'
    ) {
      return nodeName(parent)
    }
    if (TSJS_FN_SCOPE_TYPES.has(parent.type)) return null
    parent = parent.parent
  }
  return null
}

function signatureHeader(declaration: string, body: TsNode | null): string {
  if (body === null) return declaration
  const bodyStart = declaration.lastIndexOf(body.text)
  return bodyStart < 0 ? declaration : declaration.slice(0, bodyStart).trimEnd()
}

/** Collect callable TypeScript declarations and only the types in their signatures. */
export function extractTsSignatureInfos(root: TsNode, symbolName?: string): TsSignatureInfo[] {
  const signatures: TsSignatureInfo[] = []
  const visit = (node: TsNode, insideFunction: boolean): void => {
    if (TSJS_SIGNATURE_TYPES.has(node.type) && !insideFunction) {
      const owner = signatureOwner(node)
      const name = signatureName(node, owner)
      if (name !== null) {
        const parentName = enclosingTypeName(node)
        const qualifiedName = parentName === null ? name : `${parentName}.${name}`
        if (symbolName === undefined || symbolName === name || symbolName === qualifiedName) {
          const declaration = declarationText(owner)
          const body = node.childForFieldName('body')
          signatures.push({
            name,
            qualifiedName,
            kind:
              node.type === 'method_definition' ||
              node.type === 'method_signature' ||
              node.type === 'abstract_method_signature'
                ? 'method'
                : 'function',
            declaration,
            signature: signatureHeader(declaration, body),
            references: signatureTypeReferences(node, owner),
          })
        }
      }
    }
    const childInsideFunction = insideFunction || TSJS_FN_SCOPE_TYPES.has(node.type)
    for (const child of node.namedChildren) visit(child, childInsideFunction)
  }
  visit(root, false)
  return signatures
}

// tree-sitter node bindings can hand back a fresh wrapper object per accessor call, so `===` between two accesses of what is structurally the same node is unreliable; compare position and type instead.
function sameNode(a: TsNode | null, b: TsNode | null): boolean {
  return a !== null && b !== null && a.type === b.type && a.startPosition.row === b.startPosition.row && a.startPosition.column === b.startPosition.column && a.endPosition.row === b.endPosition.row && a.endPosition.column === b.endPosition.column
}

/** Climbs through parens (and, once, a `!`/`void`/`+` unary wrapper) from `node` to find whether it is the immediately-invoked callee of a call expression sitting directly at an expression-statement. */
function isIifeCallee(node: TsNode): boolean {
  let cur: TsNode = node
  let parent = cur.parent
  while (parent !== null && parent.type === 'parenthesized_expression') {
    cur = parent
    parent = cur.parent
  }
  if (parent === null || parent.type !== 'call_expression' || !sameNode(parent.childForFieldName('function'), cur)) return false
  let stmt: TsNode | null = parent.parent
  while (stmt !== null && stmt.type === 'parenthesized_expression') stmt = stmt.parent
  if (stmt !== null && stmt.type === 'unary_expression' && ['!', 'void', '+'].includes(stmt.childForFieldName('operator')?.text ?? '')) {
    stmt = stmt.parent
    while (stmt !== null && stmt.type === 'parenthesized_expression') stmt = stmt.parent
  }
  return stmt !== null && stmt.type === 'expression_statement'
}

/** True when `node` is the callback argument of one of the fixed module-wrapper idioms (`document.addEventListener('DOMContentLoaded', fn)`, `$(fn)`, `define(..., fn)`, `require(..., fn)`) invoked directly as a statement. Deliberately narrow: an ordinary event callback (a `click` handler, say) does not match, so it still opens a real function scope. */
function isModuleWrapperCallback(node: TsNode): boolean {
  const argsNode = node.parent
  if (argsNode === null || argsNode.type !== 'arguments') return false
  const call = argsNode.parent
  if (call === null || call.type !== 'call_expression' || call.parent === null || call.parent.type !== 'expression_statement') return false
  const callee = call.childForFieldName('function')
  if (callee === null) return false
  if (callee.type === 'identifier' && (callee.text === '$' || callee.text === 'define' || callee.text === 'require')) return true
  if (callee.type === 'member_expression') {
    const object = callee.childForFieldName('object')
    const property = callee.childForFieldName('property')
    const first = argsNode.namedChildren[0]
    return object?.type === 'identifier' && object.text === 'document' && property?.text === 'addEventListener' && first?.type === 'string' && first.text.includes('DOMContentLoaded')
  }
  return false
}

// Right-hand sides that make an assignment a definition rather than a value.
const TSJS_FN_VALUE_TYPES: ReadonlySet<string> = new Set(['arrow_function', 'function_expression', 'function'])

// The nameless definitions `export default` can carry (`function () {}`, `function* () {}`, `() => {}`, `class {}`, an options object `{ ... }`, a factory call `defineConfig({ ... })`), mapped to the kind each is indexed under as `default`. A bare name or member (`export default foo`) is absent on purpose: it points at a value defined elsewhere, which is indexed under its own name.
const TSJS_ANONYMOUS_DEFAULT_KIND: ReadonlyMap<string, string> = new Map([
  ...[...TSJS_FN_VALUE_TYPES, 'generator_function'].map((type) => [type, 'function'] as const),
  ['class', 'class'],
  ['object', 'variable'],
  ['call_expression', 'variable'],
])

// Type-only wrappers around an `export default` value (`{ ... } satisfies Config`, `{ ... } as Config`): the kind comes from the expression inside, the span from the whole wrapper.
const TSJS_TYPE_WRAPPERS: ReadonlySet<string> = new Set(['satisfies_expression', 'as_expression'])

// Is this node the bare `module.exports` member expression?
function isModuleExports(node: TsNode): boolean {
  if (node.type !== 'member_expression') return false
  const obj = node.childForFieldName('object')
  const prop = node.childForFieldName('property')
  return obj !== null && prop !== null && obj.type === 'identifier' && obj.text === 'module' && prop.text === 'exports'
}

// The symbol a module-scope CommonJS or prototype assignment defines, or null. `exports.X` / `module.exports.X` bound to a function is function X, `A.prototype.X` bound to a function is method X of A, and `module.exports = function name() {}` (or a named class) is that name. Anonymous exports and non-function values are not definitions.
function commonJsAssignmentSymbol(stmt: TsNode, filePath: string, lines: readonly string[]): SymbolEntry | null {
  const assign = stmt.namedChildren[0]
  if (assign === undefined || assign.type !== 'assignment_expression') return null
  const left = assign.childForFieldName('left')
  const right = assign.childForFieldName('right')
  if (left === null || right === null || left.type !== 'member_expression') return null
  const isFn = TSJS_FN_VALUE_TYPES.has(right.type)
  if (isModuleExports(left)) {
    // `module.exports = <named function or class>` takes the expression's own name; an anonymous one has none to index.
    const own = right.type === 'function_expression' || right.type === 'class' ? right.childForFieldName('name') : null
    if (own === null || own.text === '') return null
    return makeSymbol(filePath, own.text, right.type === 'class' ? 'class' : 'function', stmt, lines, 'c')
  }
  if (!isFn) return null
  const obj = left.childForFieldName('object')
  const prop = left.childForFieldName('property')
  if (obj === null || prop === null || prop.type !== 'property_identifier') return null
  if (obj.type === 'identifier' && obj.text === 'exports') return makeSymbol(filePath, prop.text, 'function', stmt, lines, 'c')
  if (isModuleExports(obj)) return makeSymbol(filePath, prop.text, 'function', stmt, lines, 'c')
  if (obj.type === 'member_expression' && obj.childForFieldName('property')?.text === 'prototype') {
    const owner = obj.childForFieldName('object')
    if (owner === null) return null
    const sym = makeSymbol(filePath, prop.text, 'method', stmt, lines, 'c')
    return { ...sym, parent: owner.text }
  }
  return null
}

// The class rows of `module.exports = { Name: class {} }`: a function-valued property is already a method row from the object-literal path, so only a class-valued one is added here.
function commonJsObjectClassSymbols(stmt: TsNode, filePath: string, lines: readonly string[]): SymbolEntry[] {
  const assign = stmt.namedChildren[0]
  if (assign === undefined || assign.type !== 'assignment_expression') return []
  const left = assign.childForFieldName('left')
  const right = assign.childForFieldName('right')
  if (left === null || right === null || right.type !== 'object' || !isModuleExports(left)) return []
  const out: SymbolEntry[] = []
  for (const pair of right.namedChildren) {
    if (pair.type !== 'pair') continue
    const key = pair.childForFieldName('key')
    const value = pair.childForFieldName('value')
    if (key === null || value === null || value.type !== 'class') continue
    if (key.type !== 'identifier' && key.type !== 'property_identifier' && key.type !== 'string') continue
    const name = key.text.replace(/^['"]|['"]$/g, '')
    if (name !== '') out.push(makeSymbol(filePath, name, 'class', pair, lines, 'c'))
  }
  return out
}

/** Walk a TS/JS tree collecting symbols. Descends into export statements (so `export function f` is captured) and class bodies (for methods), and unwraps `const`/`let`/`var` declarators whose initializer is a function/arrow. */
export function extractTsJsSymbols(root: TsNode, filePath: string, lines: readonly string[]): SymbolEntry[] {
  const out: SymbolEntry[] = []

  const visit = (node: TsNode, insideFunction: boolean): void => {
    const kind = TSJS_KIND_BY_TYPE.get(node.type)
    // A local `function` declaration nested inside a function body is a local, exactly like a local const/let/var below -- exclude it from the top-level index the same way.
    const isLocalFunction = insideFunction && (node.type === 'function_declaration' || node.type === 'generator_function_declaration')
    // A member of an inline type literal is not a definition either -- see isNamedTypeMember.
    const isAnonymousTypeMember = TSJS_TYPE_MEMBER_TYPES.has(node.type) && !isNamedTypeMember(node)
    if (kind !== undefined && !isLocalFunction && !isAnonymousTypeMember) {
      const name = nodeName(node)
      if (name !== null && name !== '') {
        const decorators = leadingTsDecorators(node)
        if (decorators.length === 0) {
          out.push(makeSymbol(filePath, name, kind, node, lines, 'c'))
        } else {
          // The doc comment (if any) sits above the leading decorator, not above the decorated node itself -- look up from the same widened lineStart used for the range below.
          const lineStart = decorators[0]!.startPosition.row + 1
          // The decorated node may itself sit inside `export`/`declare`, whose keywords fall between the decorator and the node.
          const decoratedEnd = widenToDeclaration(node).endPosition.row + 1
          out.push({
            filePath,
            name,
            kind,
            lineStart,
            lineEnd: decoratedEnd,
            // Read the body off the file rather than gluing the decorator and the node together with a newline: `@dec export class X {}` has no newline between them, and the glued form both invents one and drops the `export` that sits between the two nodes. A decorated declaration yields one symbol, so taking its whole span cannot fan out. The trailing replace keeps a convention the rest of the index follows: a tree-sitter node never carries the indentation of its own first line, because it starts at the first real character. Reading the span off the file would otherwise make decorated symbols the one shape that does.
            body: lines
              .slice(lineStart - 1, decoratedEnd)
              .join('\n')
              .replace(/^[ \t]+/, ''),
            docstring: precedingDocComment(lines, lineStart, 'c'),
            parent: '',
          })
        }
      }
      // Methods live inside class bodies; descend to find nested classes too.
    }

    // Variable/const declarations bound to a function or arrow → 'function'. Only at module/class scope: a declaration inside a function/method/arrow body is a local (loop counter, temporary) and must NOT be indexed — locals pollute outline/skeleton and global `symbol` search and bloat the index. (Mirrors extractPythonSymbols threading scope through the walk.)
    if (
      !insideFunction &&
      (node.type === 'lexical_declaration' ||
        node.type === 'variable_declaration')
    ) {
      for (const child of node.namedChildren) {
        if (child.type !== 'variable_declarator') continue
        const name = child.childForFieldName('name')
        const value = child.childForFieldName('value')
        if (name === null) continue
        if (name.type === 'identifier') {
          // Simple binding: `const f = () => {}` is a function, otherwise a variable.
          const isFn =
            value !== null &&
            (value.type === 'arrow_function' ||
              value.type === 'function_expression' ||
              value.type === 'function')
          out.push(makeSymbol(filePath, name.text, isFn ? 'function' : 'variable', child, lines, 'c'))
        } else {
          // Destructuring pattern: emit one variable symbol per bound identifier (not a single junk symbol named after the whole `{ ... }` / `[ ... ]`).
          const bindings = collectPatternBindings(name)
          const elideBodies = fanOutElidesBodies(bindings.length, child.text.length)
          for (const bound of bindings) {
            const sym = makeSymbol(filePath, bound, 'variable', child, lines, 'c')
            out.push(elideBodies ? { ...sym, body: '' } : sym)
          }
        }
      }
    }
    // CommonJS exports and prototype assignments at module scope: `exports.start = function () {}`, `Animal.prototype.speak = () => {}`, `module.exports = function named() {}`.
    if (!insideFunction && node.type === 'expression_statement') {
      const assigned = commonJsAssignmentSymbol(node, filePath, lines)
      if (assigned !== null) out.push(assigned)
      out.push(...commonJsObjectClassSymbols(node, filePath, lines))
    }
    // `export default function () {}` and `export default class {}` define something with no name of its own, reachable only as the module's default export, so it is indexed as `default`: the name `symbol default` asks for. tree-sitter puts an expression on the `value` field only after `export default`; a named default export is a `declaration` and is indexed above under its own name.
    if (!insideFunction && node.type === 'export_statement') {
      const value = node.childForFieldName('value')
      const inner = value !== null && TSJS_TYPE_WRAPPERS.has(value.type) ? (value.namedChildren[0] ?? null) : value
      const kind = inner === null ? undefined : TSJS_ANONYMOUS_DEFAULT_KIND.get(inner.type)
      if (value !== null && inner !== null && kind !== undefined && nodeName(inner) === null) out.push(makeSymbol(filePath, 'default', kind, value, lines, 'c'))
    }
    // Class fields bound to a function/arrow are method-equivalent members (auto-bound handlers); index them as 'method'. Data fields are skipped, matching the no-member-indexing convention. TS exposes the field name on `name`, JS on `property`.
    if (node.type === 'public_field_definition' || node.type === 'field_definition') {
      const fieldName = node.childForFieldName('name') ?? node.childForFieldName('property')
      const value = node.childForFieldName('value')
      if (
        fieldName !== null &&
        value !== null &&
        (value.type === 'arrow_function' ||
          value.type === 'function_expression' ||
          value.type === 'function')
      ) {
        out.push(makeSymbol(filePath, fieldName.text, 'method', node, lines, 'c'))
      }
    }

    // Object literal property methods / handlers / chart configs / plugin objects, e.g. `const config = { labels: [...], update: () => {} }` or `plugins: { legend: { ... } }`. A `method_definition` here (`{ myHandler() { ... } }`) is already indexed by the generic TSJS_KIND_BY_TYPE path above, which does not gate on the parent, so only the `pair` shape (arrow/function-expression values, and nested config objects) needs handling here.
    if (node.type === 'pair' && node.parent?.type === 'object') {
      const key = node.childForFieldName('key')
      const value = node.childForFieldName('value')
      if (key !== null && value !== null) {
        const keyName = key.type === 'identifier' || key.type === 'property_identifier' || key.type === 'string'
          ? key.text.replace(/^['"]|['"]$/g, '')
          : null
        if (keyName !== null && keyName !== '') {
          const isFn =
            value.type === 'arrow_function' ||
            value.type === 'function_expression' ||
            value.type === 'function'
          const isObjectOrArray = value.type === 'object' || value.type === 'array'
          if (isFn) {
            out.push(makeSymbol(filePath, keyName, 'method', node, lines, 'c'))
          } else if (isObjectOrArray && (node.endPosition.row - node.startPosition.row >= 1)) {
            // Multiline configuration blocks, chart options, data mappings, plugin configs
            out.push(makeSymbol(filePath, keyName, 'config', node, lines, 'c'))
          }
        }
      }
    }

    // An anonymous function stays module scope for its own body when it is an IIFE or a recognized module-wrapper callback invoked directly at module scope; once a real function scope has been entered, this never re-applies, so a callback nested inside a transparent wrapper (a `click` handler, say) still opens a real scope.
    const isAnonymousFn = node.type === 'function_expression' || node.type === 'arrow_function'
    const isTransparentWrapper = !insideFunction && isAnonymousFn && (isIifeCallee(node) || isModuleWrapperCallback(node))
    const childInside = insideFunction || (TSJS_FN_SCOPE_TYPES.has(node.type) && !isTransparentWrapper)
    const children = node.namedChildren
    for (let i = children.length - 1; i >= 0; i--) pending.push({ node: children[i]!, insideFunction: childInside })
  }

  // An explicit list of nodes, not recursion: a deep expression (thousands of joined strings) would overflow the call stack. Children go on in reverse so they come off in source order, the same pre-order the recursive walk had.
  const pending: Array<{ node: TsNode; insideFunction: boolean }> = [{ node: root, insideFunction: false }]
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) visit(item.node, item.insideFunction)
  return out
}

// Python node types → kind.
const PY_KIND_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['function_definition', 'function'],
  ['class_definition', 'class'],
  // PEP 695 (Python 3.12) `type X = ...` / `type X[T] = ...` statement. Its node carries no `name` field (only `left`/`right`, both wrapping a `type` node — see pythonTypeAliasName below), so nodeName() alone can never resolve it; without this entry every PEP 695 type alias in a 3.12+ codebase was silently invisible to symbol/read/outline.
  ['type_alias_statement', 'type'],
])

const PY_CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/

// `type_alias_statement`'s `left` field is a `type` node wrapping either a bare `identifier` (`type IntList = list[int]`) or a `generic_type` whose own first named child is the identifier (`type ListOrSet[T] = list[T] | set[T]`) -- never the field name lookup nodeName() uses everywhere else, so this walks the `left` subtree for the first identifier instead.
function pythonTypeAliasName(node: TsNode): string | null {
  const left = node.childForFieldName('left')
  if (left === null) return null
  let cur: TsNode | null = left
  while (cur !== null) {
    if (cur.type === 'identifier') return cur.text
    cur = cur.namedChildren[0] ?? null
  }
  return null
}

/** Walk a Python tree collecting defs and classes. A `function_definition` nested inside a `class_definition` block is recorded as a `method`; the leading docstring of a def/class (first string expression in its block) is captured into {@link SymbolEntry.docstring}. */
export function extractPythonSymbols(root: TsNode, filePath: string): SymbolEntry[] {
  const out: SymbolEntry[] = []

  const visit = (node: TsNode, insideClass: boolean): void => {
    const baseKind = PY_KIND_BY_TYPE.get(node.type)
    if (baseKind !== undefined) {
      const name = node.type === 'type_alias_statement' ? pythonTypeAliasName(node) : nodeName(node)
      if (name !== null && name !== '') {
        const kind = node.type === 'function_definition' && insideClass ? 'method' : baseKind
        // A decorated def's tree-sitter node starts at `def`/`class`, not its `@decorator` line(s) above — decorated_definition has no PY_KIND_BY_TYPE entry, so it's never the node a symbol is built from. Widen to the enclosing decorated_definition's own range (decorators through end of the def) when present, so `read`/`skeleton` include the decorator lines; name/kind/docstring still come from the inner def node so method-vs-function and class-scope detection are unaffected.
        const rangeNode = node.parent?.type === 'decorated_definition' ? node.parent : node
        // pythonDocstring() reads a `body` field that only function_definition/class_definition carry; type_alias_statement has none, so calling it unconditionally would be a childForFieldName() no-op returning '' anyway, but skip explicitly for clarity.
        const docstring = node.type === 'type_alias_statement' ? '' : pythonDocstring(node)
        out.push({
          ...makeSymbol(filePath, name, kind, rangeNode),
          docstring,
        })
      }
    }

    // A module-level `NAME = value` (or `NAME: T = value`) with an all-caps name is a constant; locals, class attributes and lowercase names are left out.
    if (node.type === 'expression_statement' && node.parent?.type === 'module') {
      const assign = node.namedChildren[0]
      const left = assign?.type === 'assignment' ? assign.childForFieldName('left') : null
      if (left?.type === 'identifier' && PY_CONSTANT_NAME.test(left.text)) out.push(makeSymbol(filePath, left.text, 'variable', node))
    }

    for (const child of node.namedChildren) {
      // A def's method-ness is set by its nearest enclosing *definition*: a class body makes children class-scoped; entering a function body resets it; any other node (block, if/try/for/while/with) inherits the current scope, so a method defined inside a control-flow block in a class body is still a method.
      const childInsideClass =
        node.type === 'class_definition'
          ? true
          : node.type === 'function_definition'
            ? false
            : insideClass
      visit(child, childInsideClass)
    }
  }

  visit(root, false)
  return out
}

/** First string literal in a def/class block, stripped of quotes. */
function pythonDocstring(node: TsNode): string {
  const block = node.childForFieldName('body')
  if (block === null) return ''
  const first = block.namedChildren[0]
  if (first === undefined || first.type !== 'expression_statement') return ''
  const str = first.namedChildren[0]
  if (str === undefined || str.type !== 'string') return ''
  return stripPythonStringQuotes(str.text)
}

export function stripPythonStringQuotes(raw: string): string {
  let s = raw.trim()
  // Strip optional string prefix (r, b, f, u and combinations).
  s = s.replace(/^[A-Za-z]+/, '')
  for (const q of ['"""', "'''", '"', "'"]) {
    if (s.startsWith(q) && s.endsWith(q) && s.length >= q.length * 2) {
      return s.slice(q.length, s.length - q.length).trim()
    }
  }
  return s.trim()
}

// --- Tree-sitter extractors for Go, Rust, Ruby, Java, C++ ---

const GO_KIND_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['function_declaration', 'function'],
  ['method_declaration', 'method'],
  // An interface's declared method set (`type Reader interface { Read(...) (int, error) }`) is parsed as `method_elem` -- a distinct node type from `method_declaration` (a concrete method with a receiver and body). `method_elem` exposes its own `name` field (a `field_identifier`), exactly like `method_declaration` does, but had no map entry: every method signature declared inside a Go interface -- the entire point of the interface -- was silently invisible to `symbol`/`outline`/`skeleton`/`read`, even though the interface type itself indexed fine via `type_spec` below.
  ['method_elem', 'method'],
  // Go type/const/var names live on the nested *_spec node, not the *_declaration wrapper (which exposes no `name` field). A grouped `type (...)` / `const (...)` / `var (...)` block holds several specs, each reached by the namedChildren recursion in extractGoSymbols, so keying on the spec node yields one symbol per declared name. `type X = Y` parses as type_alias, which also carries the name field.
  ['type_spec', 'type'],
  ['type_alias', 'type'],
  ['const_spec', 'const'],
  ['var_spec', 'variable'],
])

// Go scope nodes whose bodies hold function-local declarations. A var/const/type declared inside one of these (or any block nested in it, including closures) is a local and must not pollute the global symbol index - mirrors the insideFunction threading in extractTsJsSymbols.
const GO_FN_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'function_declaration',
  'method_declaration',
  'func_literal',
])

// Go declaration kinds that are package-level symbols at top level but locals inside a function body; gated on scope. Functions and methods are never local (Go forbids nested declarations) so they emit unconditionally.
const GO_LOCAL_KINDS: ReadonlySet<string> = new Set([
  'var_spec',
  'const_spec',
  'type_spec',
  'type_alias',
  // A local interface type (`type Reader interface { Read(...) }` declared inside a func body) is itself excluded via `type_spec` above; its nested `method_elem` signatures must be excluded the same way, or a function-local interface's methods would leak into the index even though the interface type declaring them does not.
  'method_elem',
])

// Go spec nodes that can declare several names at once: `var a, b = 1, 2`, `const x, y = 3, 4`. tree-sitter-go repeats the `name` field on one spec node, and childForFieldName returns only the first, so every name after the first was absent from the index -- `symbol b` found nothing for a package-level variable that plainly exists. The declared names are exactly the direct `identifier` children: a declared type is a `type_identifier` (or a pointer/qualified node) and the assigned values live under an `expression_list`, so neither can be mistaken for a name.
const GO_MULTI_NAME_SPECS: ReadonlySet<string> = new Set(['var_spec', 'const_spec'])

// The type a Go method is declared on: the receiver's parameter type with the pointer star, any parentheses and generic type parameters (`*Box[T]` -> `Box`) stripped. Empty for a receiver with no readable type.
function goReceiverType(node: TsNode): string {
  const receiver = node.childForFieldName('receiver')
  const param = receiver?.namedChildren.find((c) => c.type === 'parameter_declaration')
  const typeText = param?.childForFieldName('type')?.text ?? ''
  return typeText.replace(/\[[^\]]*\]/g, '').replace(/[*()\s]/g, '')
}

export function extractGoSymbols(root: TsNode, filePath: string, lines: readonly string[]): SymbolEntry[] {
  const out: SymbolEntry[] = []

  const visit = (node: TsNode, insideFunction: boolean): void => {
    const kind = GO_KIND_BY_TYPE.get(node.type)
    if (kind !== undefined && !(insideFunction && GO_LOCAL_KINDS.has(node.type))) {
      if (GO_MULTI_NAME_SPECS.has(node.type)) {
        // The blank identifier declares nothing nameable; indexing it would put a `_` row in every file that discards one half of a multi-value declaration.
        const declared = node.namedChildren.filter(
          (c) => c.type === 'identifier' && c.text !== '' && c.text !== '_',
        )
        const elideBodies = fanOutElidesBodies(declared.length, node.text.length)
        for (const child of declared) {
          const sym = makeSymbol(filePath, child.text, kind, node, lines, 'c')
          out.push(elideBodies ? { ...sym, body: '' } : sym)
        }
      } else {
        const name = nodeName(node)
        if (name !== null && name !== '') {
          const sym = makeSymbol(filePath, name, kind, node, lines, 'c')
          const receiverType = node.type === 'method_declaration' ? goReceiverType(node) : ''
          out.push(receiverType !== '' ? { ...sym, parent: receiverType } : sym)
        }
      }
    }

    const childInside = insideFunction || GO_FN_SCOPE_TYPES.has(node.type)
    for (const child of node.namedChildren) {
      visit(child, childInside)
    }
  }

  visit(root, false)
  return out
}

const RUST_KIND_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['function_item', 'function'],
  ['struct_item', 'struct'],
  ['enum_item', 'enum'],
  ['impl_item', 'impl'],
  ['trait_item', 'trait'],
  ['type_item', 'type'],
  ['const_item', 'const'],
  // `mod foo { ... }` / `mod foo;` — Rust modules are ubiquitous (submodule trees, `#[cfg(test)] mod tests`) and parse as `mod_item`, which was absent here, so every module declaration was silently dropped from the index. Reuses the 'module' kind already used by the Ruby extractor. Not added to RUST_LOCAL_KINDS below: like a nested struct/fn, a mod declared inside a function body stays indexed (only value bindings — `const` — are treated as function-local noise).
  ['mod_item', 'module'],
  // Unbodied `fn` signatures — trait required methods (`fn find(&self) -> u32;` inside a `trait` block) and `extern "C" { ... }` foreign-function declarations — parse as `function_signature_item`, NOT `function_item` (which requires a body). Absent here, so every trait interface method without a default body and every FFI declaration was silently dropped from the index: `token-goat symbol`
  // / `read` returned nothing for them even though the trait/extern block itself indexed. Mapped to
  // 'function', matching bodied `function_item`, so a trait's methods index whether or not they carry a default body. Not a value binding, so it never appears as a function-local — no RUST_LOCAL_KINDS entry needed.
  ['function_signature_item', 'function'],
  // `extern "C" { ... }` / `extern "system" { ... }` foreign-module blocks -- unlike `trait_item` (which IS indexed, so a trait method rendered standalone still has its enclosing `trait Foo` symbol nearby for context), `foreign_mod_item` was entirely absent here, so an FFI declaration's `function_signature_item` was the ONLY trace of the block in the index -- its ABI string (`"C"` vs `"system"`, real calling-convention information) and any `#[link(name = "...")]` attribute naming the linked library were both invisible with no other symbol to find them on. Kept as its own entry (not folded into the child fn's body) to match how every other container in this extractor works: the parent supplies context, the child stays standalone.
  ['foreign_mod_item', 'extern'],
  // `macro_rules! foo { ... }` declarative macros parse as `macro_definition`, which was absent here, so every `macro_rules!` definition was silently dropped from the index. Macros are uniquely painful to lose: an invocation site (`foo!(...)`) carries no path back to the definition, so without a name index there is no cheap way to jump from a call to the `macro_rules!` block. The name lives on the standard `name` field (an `identifier`), so `nodeName` resolves it like any other item. Like `mod`/`fn`/`trait` — a definition, not a value binding — so it is NOT added to RUST_LOCAL_KINDS: a macro nested in a function stays indexed, matching how nested fns/structs are kept and only `const`/`static` value bindings are treated as function-local noise.
  ['macro_definition', 'macro'],
  // `static FOO: T = ...;` / `pub static mut COUNTER: T = ...;` bindings parse as `static_item`, which was absent here, so every `static` was silently dropped from the index — including the ubiquitous top-level `static` tables and `static mut` globals real Rust code carries. Like `const_item`, a `static` is a value binding, so it is ALSO added to RUST_LOCAL_KINDS below: a `static` declared inside a function body is function-local noise (it has `'static` lifetime but function scope) and must not pollute the global symbol index, matching how function-local `const` is excluded. Its name lives on the standard `name` field, so `nodeName` resolves it.
  ['static_item', 'static'],
  // `union Foo { ... }` (C-style untagged unions, mostly FFI/unsafe code) parse as `union_item`, which was absent here, so every union was silently dropped from the index. A union is a type definition like `struct`/`enum` — NOT a value binding — so it stays indexed even when nested, and gets no RUST_LOCAL_KINDS entry (mirroring how nested structs/enums stay indexed). Its name lives on the standard `name` field.
  ['union_item', 'union'],
  // `type Item;` (unbodied) / `type Item = Foo;` (with a default) declared inside a `trait { ... }` block — an associated type, the mechanism behind `Iterator::Item`, `Deref::Target`, and every other trait with a type member — parses as its OWN node type, `associated_type`, which is distinct from the free-standing `type_item` already mapped above (`type Alias = Foo;` at module scope). `associated_type` was absent here, so every trait associated-type declaration was silently dropped from the index, same failure shape as the `function_signature_item` gap fixed above for unbodied trait methods. Its name lives on the standard `name` field, so `nodeName` resolves it. Mapped to 'type', matching free-standing `type_item`, so both forms of "this is a type declaration" land under one kind. Not a value binding, so no RUST_LOCAL_KINDS entry — though in practice `associated_type` only ever appears inside a `trait`/`impl` body, never a fn.
  ['associated_type', 'type'],
])

// Rust scope nodes whose bodies hold function-local declarations. A `const` declared inside one of these (or any block nested in it) is a local and must not pollute the global symbol index. An `impl` block is deliberately NOT here: associated consts inside `impl` are reachable as `Type::CONST`, so they stay indexed.
const RUST_FN_SCOPE_TYPES: ReadonlySet<string> = new Set(['function_item', 'closure_expression'])

// Rust declaration kinds that are package-level symbols at top level but locals inside a function body; gated on scope. Only value bindings (`const`, `static`) are excluded - nested structs, enums, unions, functions, traits, impls, and types stay indexed, mirroring how the TS/JS extractor keeps nested classes and functions while dropping local `const`/`let`/`var`.
const RUST_LOCAL_KINDS: ReadonlySet<string> = new Set(['const_item', 'static_item'])

// Rust `#[...]` attributes (`#[derive(Debug)]`, `#[test]`, `#[async_trait]`, ...) parse as standalone `attribute_item` siblings immediately preceding the item they annotate, not as a wrapping parent node the way Python's `decorated_definition` wraps a decorated def/class. Left unhandled, an item's own tree-sitter range starts at its keyword (`fn`/`struct`/`enum`/...), silently dropping every attribute line above it from `read`/`skeleton` output and from `lineStart`. Walk backward through contiguous leading `attribute_item` siblings (there can be more than one stacked, e.g. `#[derive(Debug)]` then `#[allow(dead_code)]`) so the emitted range includes them, mirroring the Python decorator-folding fix for the same underlying gap.
function leadingRustAttributes(node: TsNode): TsNode[] {
  const attrs: TsNode[] = []
  let cur = node.previousNamedSibling
  while (cur !== null && cur.type === 'attribute_item') {
    attrs.unshift(cur)
    cur = cur.previousNamedSibling
  }
  return attrs
}

// The name an `impl` block goes by: its type with type arguments, path and reference dropped (`Wrapper<T>`, `foo::Bar`, `&Foo` -> `Wrapper`, `Bar`, `Foo`), so `Wrapper.get` finds a method of `impl<T> Wrapper<T>`. Any other type (`[u8; 3]`, `dyn Foo`) keeps its text.
function rustImplTypeName(type: TsNode | null): string | null {
  if (type === null) return null
  const inner = type.type === 'generic_type' || type.type === 'reference_type' ? type.childForFieldName('type') : null
  if (inner !== null) return rustImplTypeName(inner)
  return type.type === 'scoped_type_identifier' ? (type.childForFieldName('name')?.text ?? type.text) : type.text
}

export function extractRustSymbols(root: TsNode, filePath: string, lines: readonly string[]): SymbolEntry[] {
  const out: SymbolEntry[] = []

  const visit = (node: TsNode, insideFunction: boolean): void => {
    const kind = RUST_KIND_BY_TYPE.get(node.type)
    if (kind !== undefined && !(insideFunction && RUST_LOCAL_KINDS.has(node.type))) {
      // An `impl` block has no `name` field; the implemented type lives in a `type` field (e.g. `impl Widget` or `impl Trait for Widget`), so resolve it there. A `foreign_mod_item` (`extern "C" { ... }`) has no name field either -- there is no type/trait to name it after, so its own `extern_modifier` child's text ("extern \"C\"") stands in as the symbol name, giving the ABI string a place to be visible. All other Rust items expose their name on the `name` field.
      const name =
        node.type === 'impl_item'
          ? rustImplTypeName(node.childForFieldName('type'))
          : node.type === 'foreign_mod_item'
            ? (node.namedChildren.find((c) => c.type === 'extern_modifier')?.text ?? 'extern')
            : nodeName(node)
      if (name !== null && name !== '') {
        const attrs = leadingRustAttributes(node)
        if (attrs.length === 0) {
          out.push(makeSymbol(filePath, name, kind, node, lines, 'c'))
        } else {
          // The doc comment (if any) sits above the leading attribute, not above the annotated item itself -- look up from the same widened lineStart used for the range below.
          const lineStart = attrs[0]!.startPosition.row + 1
          out.push({
            filePath,
            name,
            kind,
            lineStart,
            lineEnd: node.endPosition.row + 1,
            body: lines
              .slice(lineStart - 1, node.endPosition.row + 1)
              .join('\n')
              .replace(/^[ \t]+/, ''),
            docstring: precedingDocComment(lines, lineStart, 'c'),
            parent: '',
          })
        }
      }
    }

    const childInside = insideFunction || RUST_FN_SCOPE_TYPES.has(node.type)
    for (const child of node.namedChildren) {
      visit(child, childInside)
    }
  }

  visit(root, false)
  return out
}

const RUBY_KIND_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['method', 'method'],
  ['singleton_method', 'method'],
  ['class', 'class'],
  ['module', 'module'],
])

// Shared walk for languages whose symbol extraction needs no function-local-scope tracking (unlike Go/Rust, which thread `insideFunction` to exclude locals). `nameFor` defaults to the common `name`-field lookup; callers with an irregular name location (e.g. C/C++ function declarators) override it. `style` is threaded through to `makeSymbol` rather than hardcoded here because callers disagree on comment syntax (Ruby's `#` vs Java/C/C++'s `//`/`/** */`).
function extractSimpleSymbols(
  root: TsNode,
  filePath: string,
  kindByType: ReadonlyMap<string, string>,
  lines: readonly string[],
  style: DocCommentStyle,
  nameFor: (node: TsNode) => string | readonly string[] | null = nodeName,
  parentFor?: (node: TsNode) => string,
  original?: string,
): SymbolEntry[] {
  const out: SymbolEntry[] = []

  const visit = (node: TsNode): void => {
    const kind = kindByType.get(node.type)
    if (kind !== undefined) {
      const found = nameFor(node)
      // One node may name several things (a C typedef with several declarators); each name gets its own symbol.
      const names: readonly (string | null)[] = typeof found === 'object' && found !== null ? found : [found]
      const elideBodies = names.length > 1 && fanOutElidesBodies(names.length, widenToDeclaration(node).text.length)
      for (const name of names) {
        if (name !== null && name !== '') {
          const made = makeSymbol(filePath, name, kind, node, lines, style, original)
          const sym = elideBodies ? { ...made, body: '' } : made
          const parent = parentFor === undefined ? '' : parentFor(node)
          out.push(parent !== '' ? { ...sym, parent } : sym)
        }
      }
    }

    for (const child of node.namedChildren) {
      visit(child)
    }
  }

  visit(root)
  return out
}

export function extractRubySymbols(root: TsNode, filePath: string, lines: readonly string[]): SymbolEntry[] {
  return extractSimpleSymbols(root, filePath, RUBY_KIND_BY_TYPE, lines, 'hash')
}

const JAVA_KIND_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['method_declaration', 'method'],
  ['class_declaration', 'class'],
  ['interface_declaration', 'interface'],
  ['enum_declaration', 'enum'],
  ['constructor_declaration', 'method'],
  ['record_declaration', 'class'],
  ['annotation_type_declaration', 'interface'],
  // An annotation type's members (`String value() default "";`, `int count();` inside an `@interface` body) parse as `annotation_type_element_declaration` -- a distinct node type from `method_declaration`, even though it is the exact same "signature-shaped declaration" as an interface method. It exposes its own `name` field (an `identifier`), same shape as `method_declaration`, but had no map entry here: every annotation member was silently invisible to `symbol`/`outline`/`skeleton`/`read`, even though the annotation type itself indexed fine via `annotation_type_declaration` above. Mapped to 'method' to match how a Go interface's `method_elem` and a Rust trait's `function_signature_item` are folded into the same kind as their bodied counterparts.
  ['annotation_type_element_declaration', 'method'],
])

export function extractJavaSymbols(root: TsNode, filePath: string, lines: readonly string[]): SymbolEntry[] {
  return extractSimpleSymbols(root, filePath, JAVA_KIND_BY_TYPE, lines, 'c')
}

const CPP_KIND_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['function_definition', 'function'],
  ['class_specifier', 'class'],
  ['struct_specifier', 'struct'],
  ['enum_specifier', 'enum'],
  // `union_specifier` exposes the same `name` field (a `type_identifier`) as struct/enum in both the C and C++ grammars, so a named union indexes as kind 'union' and is visible to `types`.
  ['union_specifier', 'union'],
  // A `typedef ... Alias;` parses as `type_definition`; its aliased name lives on the nested `declarator` chain, not a `name` field. The dominant real-world form `typedef struct { ... } Alias;` (anonymous tag) otherwise indexes nothing at all: the inner struct/enum/union specifier has no `name`, and the alias itself was never reached. Kind 'type' matches how the TS/Go/Rust type aliases are indexed and is in `types`' TYPE_KINDS.
  ['type_definition', 'type'],
  // `using Alias = Type;` (the C++11 alias-declaration form) parses as `alias_declaration`, a distinct node type from `type_definition` above -- it had no entry here, so every C++11-style type alias was silently invisible to symbol/outline/skeleton/types even though its `name` field (a `type_identifier`) resolves fine via the default nodeName() lookup, unlike typedef's declarator-chain descent (cTypedefAliasName). Kind 'type' matches type_definition's convention.
  ['alias_declaration', 'type'],
  // `namespace Foo { ... }` (including the C++17 nested `namespace A::B { ... }` shorthand) parses as `namespace_definition`, which had no entry here, so the namespace itself was silently dropped from the index -- `symbol`/`outline`/`skeleton` never showed the declaration line, even though everything nested inside it still indexed (extractSimpleSymbols always recurses into children regardless of the parent's kind-map membership). The default `nodeName` lookup (childForFieldName('name')) resolves both the simple `namespace_identifier` case and the nested `nested_namespace_specifier` case (whose `.text` is the full `A::B` path) without any special-casing. An anonymous `namespace { ... }` has no `name` field, so `nodeName` returns null and it is correctly skipped -- matching how an anonymous struct/enum/union tag is only ever indexed via its typedef alias, never as a bare symbol of its own. Kind 'namespace', not 'module' (already used for Rust `mod`/Ruby `module`), since C++ namespaces are reopenable and additive rather than a single owning declaration -- and NOT added to graph_commands.ts's TYPE_KINDS, since a namespace is a container, not a type declaration (mirrors 'module' being absent from TYPE_KINDS for the same reason).
  ['namespace_definition', 'namespace'],
  // A bodiless function prototype (`int add(int a, int b);`) parses as a plain `declaration`, NOT `function_definition` (which requires a `{ ... }` body) -- the dominant content of any C/C++ header file, which is almost entirely prototypes forward-declaring functions defined elsewhere. Pre-fix, every one of these was silently dropped: `symbol`/`read`/`outline` on a header returned nothing for its declared API surface. `declaration` is also the node type for every plain variable/extern declaration (`int x;`, `extern int y;`) and for a function-pointer *variable* (`int (*fp)(int);`, whose declarator, confusingly, ALSO nests a `function_declarator` around a `parenthesized_declarator`), so this can't be a blanket kind-map entry the way struct/enum/union are -- `cFunctionPrototypeName` below does the real filtering by inspecting the declarator shape, and returns null (silently skipped, matching how an unnamed struct/enum tag is skipped) for anything that isn't a genuine function prototype.
  ['declaration', 'function'],
  // A method a class body only declares (`QSize sizeHint() const override;`, `virtual void Fire() = 0;`) parses as `field_declaration`, as does every data member; cFunctionPrototypeName keeps the function-shaped ones and drops fields and function-pointer fields.
  ['field_declaration', 'function'],
  // A `#define` with a value (`#define SQLITE_BUSY 5`) is a constant and one with arguments (`#define MAX(a, b) ...`) is a macro; cMacroDefinitionName drops include guards and reserved names.
  ['preproc_def', 'constant'],
  ['preproc_function_def', 'macro'],
])

/** The name a `#define` is stored under, or null for one that is no row: an include guard or flag (a definition with no value), and a name that begins with two underscores (compiler and platform words). */
function cMacroDefinitionName(node: TsNode): string | null {
  const name = nodeName(node)
  if (name === null || name.startsWith('__')) return null
  if ((node.childForFieldName('value')?.text.trim() ?? '') === '') return null
  return name
}

/** The name of a function written as a capital-letter macro call (`NODE_METHOD(JS_prepare) { ... }`: no return type, a body): its last argument when that is a plain word, else the macro's own name. Names may repeat, so no uniqueness is checked. */
function cMacroMadeFunctionName(node: TsNode, name: string): string {
  if (!isUpperWord(name) || node.childForFieldName('type') !== null || node.childForFieldName('body') === null) return name
  if (node.parent?.type === 'field_declaration_list') return name
  const declarator = node.childForFieldName('declarator')
  if (declarator?.type !== 'function_declarator' || declarator.childForFieldName('declarator')?.type !== 'identifier') return name
  const params = declarator.childForFieldName('parameters')?.namedChildren ?? []
  const last = params[params.length - 1]
  if (last?.type !== 'parameter_declaration' || last.namedChildren.length !== 1) return name
  const word = last.namedChildren[0]
  return word?.type === 'type_identifier' && last.childForFieldName('declarator') === null ? word.text : name
}

export function extractCppSymbols(root: TsNode, filePath: string, lines: readonly string[], original?: string): SymbolEntry[] {
  // C/C++ function and typedef-alias names live in a nested `declarator` chain, not a `name` field, so descend it; other specifiers (class/struct/enum/union) do expose a `name` field.
  return extractSimpleSymbols(
    root,
    filePath,
    CPP_KIND_BY_TYPE,
    lines,
    'c',
    (node) => {
      if (node.type === 'function_definition') {
        const own = cFunctionName(node)
        return own === null ? null : cMacroMadeFunctionName(node, own)
      }
      return node.type === 'preproc_def' || node.type === 'preproc_function_def'
        ? cMacroDefinitionName(node)
        : node.type === 'type_definition'
          ? cTypedefAliasNames(node)
          : node.type === 'declaration' || node.type === 'field_declaration'
            ? cFunctionPrototypeName(node)
            : C_TAG_SPECIFIER_TYPES.has(node.type) && node.childForFieldName('body') === null
              ? null
              : nodeName(node)
    },
    cMethodParent,
    original,
  )
}

/** A copy of a C or C++ file's text with macro noise blanked, plus the 1-based inclusive line ranges blanked as `#else` branches. */
export interface BlankedCpp {
  readonly text: string
  readonly elseLines: readonly (readonly [number, number])[]
}

const CPP_CALLING_WORDS: ReadonlySet<string> = new Set(['WINAPI', 'WINBASEAPI', 'CALLBACK', 'APIENTRY'])
const CPP_EXPORT_SUFFIXES: readonly string[] = ['_EXTERN', '_EXPORT', '_API']
// Double-underscore words the C and C++ grammars read themselves; any other lowercase one between two words (`static int __init foo(void)`) is a kernel macro.
const DUNDER_KEPT: ReadonlySet<string> = new Set([
  '__attribute__', '__declspec', '__asm', '__asm__', '__inline', '__inline__', '__forceinline', '__restrict', '__restrict__', '__extension__',
  '__volatile', '__volatile__', '__const', '__const__', '__signed__', '__typeof', '__typeof__', '__cdecl', '__stdcall', '__fastcall', '__thiscall',
  '__vectorcall', '__clrcall', '__int64', '__int128', '__alignof', '__alignof__', '__thread', '__w64', '__ptr32', '__ptr64', '__unaligned', '__based',
  '__noreturn', '__func__', '__try', '__except', '__finally', '__leave',
])

const isWordStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
const isWordChar = (c: number): boolean => isWordStart(c) || (c >= 48 && c <= 57)
const isUpperWord = (w: string): boolean => /^[A-Z][A-Z0-9_]*$/.test(w)

/** Blank, in one linear pass, the lines and words that a C or C++ grammar cannot read, keeping every offset and line break: conditional directive lines and the branches after an `#else` or `#elif`; export and calling-convention words; a capital-letter word between `class`, `struct` or `enum` and the name; a line inside a struct, class or union body that is one capital-letter word or a call of one; and a kernel-style `__word` between two words. `null` when nothing was blanked. Linear: the index only moves forward, and every look-ahead stops at the next token. */
export function blankCppMacros(text: string): BlankedCpp | null {
  const n = text.length
  const ranges: [number, number][] = []
  const elseRanges: [number, number][] = []
  const conds: boolean[] = []
  const braces: boolean[] = []
  let elseCount = 0
  let elseStart = 0
  let atLineStart = true
  let pendingAgg = false
  let prevWord = ''
  let lastSig = 0 // char code of the last significant character; 97 stands for the end of a word
  let i = 0
  const eolFrom = (from: number): number => {
    const e = text.indexOf('\n', from)
    return e < 0 ? n : e
  }
  const endsWithBackslash = (eol: number): boolean => {
    const p = eol > 0 && text.charCodeAt(eol - 1) === 13 ? eol - 2 : eol - 1
    return p >= 0 && text.charCodeAt(p) === 92
  }
  const skipBlank = (from: number): number => {
    let k = from
    while (k < n && (text.charCodeAt(k) === 32 || text.charCodeAt(k) === 9 || text.charCodeAt(k) === 10 || text.charCodeAt(k) === 13)) k++
    return k
  }
  const wordEnd = (from: number): number => {
    let k = from
    while (k < n && isWordChar(text.charCodeAt(k))) k++
    return k
  }
  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 10) {
      atLineStart = true
      i++
      continue
    }
    if (c === 32 || c === 9 || c === 13 || c === 12 || c === 11) {
      i++
      continue
    }
    const wasLineStart = atLineStart
    atLineStart = false
    if (c === 35 && wasLineStart) {
      // A directive, with its backslash-continued lines.
      let e = eolFrom(i)
      while (e < n && endsWithBackslash(e)) e = eolFrom(e + 1)
      const w0 = skipBlank(i + 1)
      const word = text.slice(w0, wordEnd(w0))
      if (word === 'if' || word === 'ifdef' || word === 'ifndef') {
        conds.push(false)
        if (elseCount === 0) ranges.push([i, e])
      } else if (word === 'else' || word === 'elif' || word === 'elifdef' || word === 'elifndef') {
        if (conds.length > 0 && conds[conds.length - 1] === false) {
          conds[conds.length - 1] = true
          if (elseCount++ === 0) elseStart = i
        } else if (elseCount === 0) ranges.push([i, e])
      } else if (word === 'endif') {
        const wasElse = conds.pop()
        if (wasElse === true) {
          if (--elseCount === 0) elseRanges.push([elseStart, e])
        } else if (elseCount === 0) ranges.push([i, e])
      }
      i = e
      continue
    }
    if (elseCount > 0) {
      // Inside a branch that is blanked: only the directives that close it matter.
      i = eolFrom(i)
      continue
    }
    if (c === 47) {
      const d = text.charCodeAt(i + 1)
      if (d === 47) {
        i = eolFrom(i)
        continue
      }
      if (d === 42) {
        const close = text.indexOf('*/', i + 2)
        i = close < 0 ? n : close + 2
        continue
      }
      lastSig = c
      i++
      continue
    }
    if (c === 34 || c === 39) {
      let j = i + 1
      while (j < n) {
        const e = text.charCodeAt(j)
        if (e === 92) j += 2
        else if (e === c) {
          j++
          break
        } else if (e === 10) break
        else j++
      }
      i = Math.min(j, n)
      lastSig = c
      continue
    }
    if (isWordStart(c)) {
      const j = wordEnd(i)
      const word = text.slice(i, j)
      const next = skipBlank(j)
      const nextCode = next < n ? text.charCodeAt(next) : 0
      if (word === 'class' || word === 'struct' || word === 'union' || word === 'enum') {
        // `enum class Color {` is an enum body, not a class body.
        if (word !== 'enum' && prevWord !== 'enum') pendingAgg = true
        // `class V8_EXPORT BigInt : public Numeric {`: the capital-letter word before the name.
        if (isWordStart(nextCode)) {
          const k2 = wordEnd(next)
          const w1 = text.slice(next, k2)
          const after = skipBlank(k2)
          if (isUpperWord(w1) && isWordStart(after < n ? text.charCodeAt(after) : 0)) {
            const k3 = wordEnd(after)
            const tail = skipBlank(k3)
            const t = tail < n ? text.charCodeAt(tail) : 0
            if (text.slice(after, k3) !== 'final' && (t === 123 || t === 58 || text.startsWith('final', tail))) {
              ranges.push([next, k2])
              i = k2
              prevWord = word
              lastSig = 97
              continue
            }
          }
        }
      } else if ((CPP_CALLING_WORDS.has(word) || (isUpperWord(word) && CPP_EXPORT_SUFFIXES.some((s) => word.endsWith(s)))) && nextCode !== 40) {
        ranges.push([i, j])
      } else if (braces.length > 0 && braces[braces.length - 1] === true && wasLineStart && word.length > 1 && isUpperWord(word)) {
        // A line inside a struct or class body that is one capital-letter word, or a call of one: `UV_REQ_FIELDS`, `Q_PROPERTY(int a READ a)`.
        let k = j
        while (k < n && (text.charCodeAt(k) === 32 || text.charCodeAt(k) === 9)) k++
        let end = -1
        if (k >= n || text.charCodeAt(k) === 10 || text.charCodeAt(k) === 13) end = j
        else if (text.charCodeAt(k) === 40) {
          let depth = 0
          let m = k
          for (; m < n; m++) {
            const e = text.charCodeAt(m)
            if (e === 10) break
            if (e === 40) depth++
            else if (e === 41 && --depth === 0) break
          }
          if (m < n && text.charCodeAt(m) === 41) {
            let t = m + 1
            while (t < n && (text.charCodeAt(t) === 32 || text.charCodeAt(t) === 9)) t++
            if (t >= n || text.charCodeAt(t) === 10 || text.charCodeAt(t) === 13) end = m + 1
          }
        }
        if (end >= 0) {
          ranges.push([i, end])
          i = end
          continue
        }
      } else if (word.charCodeAt(0) === 95 && word.charCodeAt(1) === 95 && /^__[a-z][a-z0-9_]*$/.test(word) && !DUNDER_KEPT.has(word) && !word.startsWith('__builtin') && !word.startsWith('__has_') && (lastSig === 97 || lastSig === 42) && isWordStart(nextCode)) {
        ranges.push([i, j])
      }
      prevWord = word
      lastSig = 97
      i = j
      continue
    }
    if (c === 123) {
      braces.push(pendingAgg)
      pendingAgg = false
    } else if (c === 125) braces.pop()
    else if (c === 59 || c === 40 || c === 41 || c === 61) pendingAgg = false
    lastSig = c
    i++
  }
  if (elseCount > 0) elseRanges.push([elseStart, n])
  const all = [...ranges, ...elseRanges].sort((a, b) => a[0] - b[0])
  if (all.length === 0) return null
  const out: string[] = []
  let keep = 0
  for (const [s, e] of all) {
    if (s < keep) continue
    out.push(text.slice(keep, s), text.slice(s, e).replace(/[^\r\n]/g, ' '))
    keep = e
  }
  out.push(text.slice(keep))
  // The else ranges as line numbers, found in one forward walk over the line breaks.
  const elseLines: [number, number][] = []
  let line = 1
  let at = 0
  const lineOf = (offset: number): number => {
    for (let p = text.indexOf('\n', at); p >= 0 && p < offset; p = text.indexOf('\n', at)) {
      line++
      at = p + 1
    }
    return line
  }
  for (const [s, e] of elseRanges) {
    const first = lineOf(s)
    elseLines.push([first, lineOf(Math.max(s, e - 1))])
  }
  return { text: out.join(''), elseLines }
}

// A struct/class/union/enum specifier names a definition only when it carries a body. Without one it is a forward declaration (`class Engine;`) or a use of the type (`struct list *next;`, a parameter, a cast), and indexing those buried the one real definition under a symbol per mention.
const C_TAG_SPECIFIER_TYPES: ReadonlySet<string> = new Set(['struct_specifier', 'class_specifier', 'union_specifier', 'enum_specifier'])

// The class a C++ member function belongs to: the class whose body holds it, else the scope written before the name of an out-of-class definition (`Widget::~Widget`, `ns::Widget::run`). `''` for a free function or anything that is not a function.
function cMethodParent(node: TsNode): string {
  if (node.type !== 'function_definition' && node.type !== 'declaration' && node.type !== 'field_declaration') return ''
  // A member declared under `template <...>` sits in a template_declaration; look through it to the class body.
  let body = node.parent
  if (body !== null && body.type === 'template_declaration') body = body.parent
  const owner = body?.parent ?? null
  if (body !== null && body.type === 'field_declaration_list' && owner !== null && (owner.type === 'class_specifier' || owner.type === 'struct_specifier' || owner.type === 'union_specifier')) {
    return owner.childForFieldName('name')?.text ?? ''
  }
  let cur: TsNode | null = node.childForFieldName('declarator')
  for (let i = 0; cur !== null && i < 16; i++) {
    if (cur.type === 'qualified_identifier') {
      // `ns::Widget::run` nests as qualified(ns, qualified(Widget, run)); the owner is the scope of the innermost level.
      let inner: TsNode = cur
      for (let j = 0; j < 16; j++) {
        const next = inner.childForFieldName('name')
        if (next === null || next.type !== 'qualified_identifier') break
        inner = next
      }
      const scope = inner.childForFieldName('scope')
      // A template scope (`Box<T>::get`) is the class `Box`; a global `::f` has no scope text.
      return scope === null ? '' : scope.text.replace(/<.*$/s, '').trim()
    }
    cur = innerDeclarator(cur)
  }
  return ''
}

// True for the body of a lambda or of a function_definition whose declarator holds a function_declarator. A C header's `namespace guarded {` read by the C grammar is a definition with a bare-identifier declarator: its "body" holds the file's real prototypes, which must stay.
function isFunctionBody(body: TsNode): boolean {
  const owner = body.parent
  if (owner === null) return false
  if (owner.type === 'lambda_expression') return true
  if (owner.type !== 'function_definition') return false
  let cur: TsNode | null = owner.childForFieldName('declarator')
  for (let i = 0; cur !== null && i < 16; i++) {
    if (cur.type === 'function_declarator') return true
    cur = innerDeclarator(cur)
  }
  return false
}

/** Resolve a bodiless C/C++ `declaration` node to a function name IFF its declarator chain is shaped like a genuine function prototype, not a plain variable or a function-pointer variable. Descends through any wrapping `pointer_declarator`/`reference_declarator` (covers a pointer/reference *return type*, e.g. `int *foo(int x);`) to the first `function_declarator`. That node's own `declarator` field is the discriminator: a real prototype's is a bare identifier (the function's name); a function-pointer *variable*'s is a `parenthesized_declarator` wrapping the pointer (`int (*fp)(int);` -- the parens group "pointer to function", not a call). Anything else (no `function_declarator` reached at all, e.g. `int x;`) isn't a function and returns null so the declaration is skipped, same as an anonymous struct/enum/union tag. */
function cFunctionPrototypeName(node: TsNode): string | null {
  // A declaration inside a function or lambda body is a local variable (`std::lock_guard<std::mutex> lock(m);` parses like a prototype), never a function.
  if (node.type !== 'field_declaration') for (let up: TsNode | null = node.parent; up !== null; up = up.parent) if (up.type === 'compound_statement' && isFunctionBody(up)) return null
  let cur: TsNode | null = node.childForFieldName('declarator') ?? operatorCastChild(node)
  // Bound the walk so a malformed/unexpected tree can never loop forever.
  for (let i = 0; cur !== null && i < 16; i++) {
    if (cur.type === 'operator_cast') return cOperatorCastName(cur)
    if (cur.type === 'function_declarator') {
      const inner = cur.childForFieldName('declarator')
      if (inner === null) return null
      if (inner.type === 'identifier' || inner.type === 'field_identifier' || inner.type === 'destructor_name' || inner.type === 'operator_name') return inner.text
      if (inner.type === 'qualified_identifier') return cNameFromText(inner.text)
      return null // e.g. parenthesized_declarator -- a function-pointer *variable*, not a prototype
    }
    if (cur.type === 'pointer_declarator' || cur.type === 'reference_declarator') {
      cur = innerDeclarator(cur)
      continue
    }
    return null // not a function-shaped declarator (plain variable, extern, etc.)
  }
  return null
}

/** The aliased name of every declarator of a C/C++ `type_definition` (`typedef T A, *B;` names both). */
function cTypedefAliasNames(node: TsNode): string[] {
  const names: string[] = []
  for (const declarator of node.childrenForFieldName('declarator')) {
    const name = cDeclaratorAliasName(declarator)
    if (name !== null) names.push(name)
  }
  return names
}

/** Descend one typedef declarator chain to the aliased `type_identifier`. */
function cDeclaratorAliasName(start: TsNode): string | null {
  let cur: TsNode | null = start
  // Bound the walk so a malformed/unexpected tree can never loop forever.
  for (let i = 0; cur !== null && i < 16; i++) {
    if (cur.type === 'type_identifier') return cur.text
    const next = cur.childForFieldName('declarator')
    // A function-pointer typedef `typedef R (*Fn)(...)` wraps the alias in a `parenthesized_declarator` that holds its inner declarator as an unnamed child.
    cur = next ?? (cur.type === 'parenthesized_declarator' ? (cur.namedChildren[0] ?? null) : null)
  }
  return null
}


// The name a C/C++ qualified_identifier stands for, from its text in one forward pass: the last top-level `::` or `.` piece, template arguments dropped, and the last word of it, because a macro between the return type and the name parses into the same node ("PASCAL_CALL WinMain"). An operator keeps its full spelling ("operator bool", "operator<").
export function cNameFromText(text: string): string {
  let depth = 0
  let segStart = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    if (depth === 0 && ch === 111 && text.startsWith('operator', i) && (i === 0 || !isWordChar(text.charCodeAt(i - 1))) && !isWordChar(text.charCodeAt(i + 8))) return text.slice(i).trim()
    if (ch === 60) depth++
    else if (ch === 62) {
      if (depth > 0) depth--
    } else if (depth === 0 && ch === 58 && text.charCodeAt(i + 1) === 58) {
      segStart = i + 2
      i++
    } else if (depth === 0 && ch === 46) segStart = i + 1
  }
  let seg = text.slice(segStart)
  const lt = seg.indexOf('<')
  if (lt >= 0) seg = seg.slice(0, lt)
  const words = seg.trim().split(/\s+/)
  return words[words.length - 1] || text
}

// A conversion operator (`operator bool() const`) is an `operator_cast` child of its declaration, with no declarator field.
function operatorCastChild(node: TsNode): TsNode | null {
  return node.namedChildren.find((c) => c.type === 'operator_cast') ?? null
}

// The name of a conversion operator, spelled the way a call site and cNameFromText spell it: `operator bool`, with the text up to its parameter list and single spaces.
function cOperatorCastName(node: TsNode): string {
  // The parameter list is the `declarator` field; a first `(` would cut a target type that holds one (`std::function<void(int)>`).
  const declarator = node.childForFieldName('declarator')
  const from = node.startIndex
  const to = declarator?.startIndex
  const cut = from !== undefined && to !== undefined ? to - from : node.text.indexOf('(')
  return (cut < 0 ? node.text : node.text.slice(0, cut)).replace(/\s+/g, ' ').trim()
}

// The declarator nested inside this one. A pointer_declarator names it `declarator`, but a C++ reference_declarator (`Widget& f()`, `int&& g()`) has no such field and holds it as its first named child, so a lookup by field alone lost every function that returns a reference.
function innerDeclarator(node: TsNode): TsNode | null {
  const named = node.childForFieldName('declarator')
  if (named !== null) return named
  return node.type === 'reference_declarator' ? (node.namedChildren[0] ?? null) : null
}

/** Descend a C/C++ function_definition's `declarator` chain to its identifier. */
export function cFunctionName(node: TsNode): string | null {
  let cur: TsNode | null = node.childForFieldName('declarator') ?? operatorCastChild(node)
  // Bound the walk so a malformed/unexpected tree can never loop forever.
  for (let i = 0; cur !== null && i < 16; i++) {
    if (cur.type === 'operator_cast') return cOperatorCastName(cur)
    if (cur.type === 'identifier' || cur.type === 'field_identifier') return cur.text
    // `~Widget` and `operator==` are their own node types, spelled the way the ref extractor spells a call to them.
    if (cur.type === 'destructor_name' || cur.type === 'operator_name') return cur.text
    if (cur.type === 'qualified_identifier') return cNameFromText(cur.text)
    cur = innerDeclarator(cur)
  }
  return null
}
