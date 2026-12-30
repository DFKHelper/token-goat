/** Call-site reference extraction via tree-sitter AST traversal. */

import { cFunctionName } from './parser_treesitter.js'
import type { TsNode } from './parser_ts_types.js'
import { DEFAULT_IMPORT_ROW_PREFIX } from './parser_types.js'
import type { Language, RefEntry } from './parser_types.js'

// Node types that introduce a named enclosing scope, per language. The walker pushes the node's `name` onto a stack while descending its children so each reference resolves to its innermost enclosing symbol.
const SCOPE_TYPES_BY_LANG: ReadonlyMap<Language, ReadonlySet<string>> = new Map([
  [
    'typescript',
    new Set([
      'function_declaration',
      'generator_function_declaration',
      'class_declaration',
      'abstract_class_declaration',
      'method_definition',
    ]),
  ],
  [
    'javascript',
    new Set([
      'function_declaration',
      'generator_function_declaration',
      'class_declaration',
      'method_definition',
    ]),
  ],
  ['python', new Set(['function_definition', 'class_definition'])],
  ['go', new Set(['function_declaration', 'method_declaration'])],
  ['rust', new Set(['function_item'])],
  [
    'java',
    new Set([
      'method_declaration',
      'constructor_declaration',
      'class_declaration',
      'interface_declaration',
      'enum_declaration',
      'record_declaration',
      'annotation_type_declaration',
    ]),
  ],
  ['c', new Set(['function_definition'])],
  ['cpp', new Set(['function_definition'])],
  ['ruby', new Set(['method', 'singleton_method', 'class', 'module'])],
])

// Node types that represent a call site, per language.
const CALL_TYPES_BY_LANG: ReadonlyMap<Language, ReadonlySet<string>> = new Map([
  ['typescript', new Set(['call_expression', 'new_expression', 'jsx_self_closing_element', 'jsx_opening_element'])],
  ['javascript', new Set(['call_expression', 'new_expression', 'jsx_self_closing_element', 'jsx_opening_element'])],
  ['python', new Set(['call'])],
  ['go', new Set(['call_expression', 'type_conversion_expression'])],
  ['rust', new Set(['call_expression', 'macro_invocation'])],
  ['java', new Set(['method_invocation', 'object_creation_expression'])],
  ['c', new Set(['call_expression'])],
  ['cpp', new Set(['call_expression', 'new_expression'])],
  ['ruby', new Set(['call'])],
])

// Builtins / globals that carry no useful "who calls X" signal. Filtered out of the refs index to keep `refs --callers` focused on project symbols. Method calls (`obj.foo()`) are captured by their property name (`foo`), so these only suppress bare-identifier calls to language builtins.
const REF_NOISE_BY_LANG: ReadonlyMap<Language, ReadonlySet<string>> = new Map([
  [
    'typescript',
    new Set([
      'require',
      'Boolean',
      'Number',
      'String',
      'Array',
      'Object',
      'Symbol',
      'BigInt',
      'parseInt',
      'parseFloat',
      'isNaN',
      'isFinite',
      'setTimeout',
      'setInterval',
      'clearTimeout',
      'clearInterval',
    ]),
  ],
  [
    'python',
    new Set([
      'print',
      'len',
      'range',
      'str',
      'int',
      'float',
      'bool',
      'list',
      'dict',
      'set',
      'tuple',
      'type',
      'isinstance',
      'issubclass',
      'hasattr',
      'getattr',
      'setattr',
      'enumerate',
      'zip',
      'sorted',
      'reversed',
      'min',
      'max',
      'sum',
      'abs',
      'open',
      'repr',
      'super',
    ]),
  ],
  // go/rust/c/cpp/ruby below cover only genuinely bare-identifier builtins (Go's predeclared functions, Rust macros, C/POSIX libc, Ruby's Kernel methods) -- the same restriction the comment above REF_NOISE_BY_LANG already documents for every language. java is deliberately left unpopulated: Java has no unqualified global builtin equivalent to these (stdout access always goes through System.out.*, a member call captured by its property name, not a bare identifier), so a bare `name` field from method_invocation is far more likely to be a real same-class helper call than a builtin -- adding entries here would risk false-negative "unreferenced" callers reports for real user methods that happen to share a common name.
  [
    'go',
    new Set([
      'len',
      'cap',
      'make',
      'new',
      'append',
      'copy',
      'delete',
      'panic',
      'recover',
      'print',
      'println',
    ]),
  ],
  [
    'rust',
    new Set([
      'println',
      'print',
      'eprintln',
      'eprint',
      'format',
      'vec',
      'write',
      'writeln',
      'assert',
      'assert_eq',
      'assert_ne',
      'debug_assert',
      'panic',
      'todo',
      'unimplemented',
      'dbg',
    ]),
  ],
  [
    'c',
    new Set([
      'printf',
      'sprintf',
      'snprintf',
      'scanf',
      'malloc',
      'calloc',
      'realloc',
      'free',
      'memcpy',
      'memset',
      'memmove',
      'strlen',
      'strcpy',
      'strcmp',
      'exit',
      'abort',
      'assert',
    ]),
  ],
  [
    'cpp',
    new Set([
      'printf',
      'sprintf',
      'snprintf',
      'scanf',
      'malloc',
      'calloc',
      'realloc',
      'free',
      'memcpy',
      'memset',
      'memmove',
      'strlen',
      'strcpy',
      'strcmp',
      'exit',
      'abort',
      'assert',
    ]),
  ],
  [
    'ruby',
    new Set([
      'puts',
      'print',
      'p',
      'pp',
      'gets',
      'require',
      'require_relative',
      'raise',
      'loop',
      'lambda',
      'proc',
      'sleep',
      'exit',
      'freeze',
      'private',
      'protected',
      'public',
      'module_function',
      'block_given?',
      'binding',
    ]),
  ],
])

// JavaScript reuses the TypeScript noise set.
const JS_NOISE = REF_NOISE_BY_LANG.get('typescript') ?? new Set<string>()
const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>()

/** Last `::`- or `.`-separated segment of a path expression text. */
function lastSegment(text: string): string {
  const parts = text.split(/::|\./)
  return parts[parts.length - 1] ?? text
}

const TSJS_FUNCTION_VALUE_TYPES: ReadonlySet<string> = new Set(['arrow_function', 'function_expression', 'function'])

/** Name of a TS/JS class field or object-literal property whose value is an arrow/function, mirroring how parser_treesitter.ts indexes them as methods (class fields keep the raw member text, object keys drop their quotes); `undefined` when `node` is not such a member. */
function tsJsFunctionValuedMemberName(node: TsNode): string | undefined {
  // TS exposes a class field's name on `name`, JS on `property`; a `pair` is a scope only directly inside an object literal.
  const isField = node.type === 'public_field_definition' || node.type === 'field_definition'
  const isPair = node.type === 'pair' && node.parent?.type === 'object'
  if (!isField && !isPair) return undefined
  const value = node.childForFieldName('value')
  if (value === null || !TSJS_FUNCTION_VALUE_TYPES.has(value.type)) return undefined
  if (isField) return (node.childForFieldName('name') ?? node.childForFieldName('property'))?.text
  const key = node.childForFieldName('key')
  if (key === null || (key.type !== 'identifier' && key.type !== 'property_identifier' && key.type !== 'string')) return undefined
  const name = key.text.replace(/^['"]|['"]$/g, '')
  return name === '' ? undefined : name
}

/** Resolve the name of the enclosing symbol a `node` introduces, or `null` if it does not introduce a named scope. Handles TS/JS `const f = () => {}` arrow and function-expression bindings, class-field arrows and object-literal function properties as named scopes in addition to the declaration node types in {@link SCOPE_TYPES_BY_LANG}. */
function scopeName(node: TsNode, language: Language): string | null {
  if (
    (language === 'typescript' || language === 'javascript') &&
    node.type === 'variable_declarator'
  ) {
    const value = node.childForFieldName('value')
    if (
      value !== null &&
      (value.type === 'arrow_function' ||
        value.type === 'function_expression' ||
        value.type === 'function')
    ) {
      return node.childForFieldName('name')?.text ?? null
    }
    return null
  }
  if (language === 'typescript' || language === 'javascript') {
    const member = tsJsFunctionValuedMemberName(node)
    if (member !== undefined) return member
  }
  const scopeTypes = SCOPE_TYPES_BY_LANG.get(language)
  if (scopeTypes !== undefined && scopeTypes.has(node.type)) {
    // C/C++ name a function via a nested `declarator` chain rather than a `name` field (e.g. `int* f()` wraps a pointer_declarator around the identifier).
    if ((language === 'c' || language === 'cpp') && node.type === 'function_definition') {
      return cFunctionName(node)
    }
    return node.childForFieldName('name')?.text ?? null
  }
  return null
}

/** Resolve the callee name of a call-site `node` for `language`. Returns the bare identifier for plain calls (`foo()`), the property/field for member or selector calls (`obj.foo()` → `foo`, `pkg.Fn()` → `Fn`), the macro name for Rust macro invocations, and the constructor name for `new` / object creation expressions. Returns `null` for shapes with no resolvable name. */
/** Bare callee identifier of a C/C++ call's `function` child, or null when the position names no identifier. Walks the wrappers structurally rather than slicing text: a templated call site nests its name in a `template_function`/`template_method` node whose own text carries the argument list (`make_unique<Foo>`), so reading that text records a name no lookup of the real callee can match, and a bare `tmpl<int>(x)` is dropped entirely. */
function cppCalleeName(node: TsNode): string | null {
  switch (node.type) {
    case 'identifier':
    case 'field_identifier':
    case 'type_identifier':
      return node.text
    // An overloaded operator's name is its own node type, and it is the spelling the extractor gives the operator's definition too, so returning the text here is what makes the two match. Measured: `r.template operator()<int>(3)` parses as `dependent_name(template, template_method(operator_name "operator()", template_argument_list "<int>"))`, so without this case the name resolved to null and the field_expression fallback below recorded `template operator()<int>` -- a spelling no symbol row ever holds, leaving the call permanently unresolvable.
    case 'operator_name':
      return node.text
    case 'template_function':
    case 'template_method':
    case 'template_type': {
      const name = node.childForFieldName('name')
      return name !== null ? cppCalleeName(name) : null
    }
    case 'qualified_identifier': {
      const name = node.childForFieldName('name')
      return name !== null ? cppCalleeName(name) : lastSegment(node.text)
    }
    case 'dependent_name': {
      // `r.template meth<int>(3)` parses as `dependent_name(template, template_method)`; the keyword is the first child, the name the last. Without this case the field_expression fallback below recorded the whole spelling, `template meth<int>`, which matches no symbol the indexer ever writes.
      const last = node.namedChildren[node.namedChildren.length - 1]
      return last !== undefined ? cppCalleeName(last) : null
    }
    case 'field_expression': {
      const field = node.childForFieldName('field')
      if (field === null) return null
      // Any other field shape keeps the plain text it resolved to before templated calls were unwrapped. Measured, not assumed: `o->~Foo()` reaches this fallback as a destructor_name whose text is `~Foo`, and `~Foo` is exactly the name the extractor gives the destructor's own definition, so the ref matches.
      return cppCalleeName(field) ?? field.text
    }
    default:
      return null
  }
}

/** The callee a call's `function` position names once the wrappers that only change a value's type or grouping are peeled: `name!()`, `(name as T)()`, `(name satisfies T)()`, `(name)()`, `(0, mod.name)()` in TypeScript/JavaScript, and a Go generic instantiation `name[T](x)` (an `index_expression` whose operand is the callee). A loop, not recursion, so a deeply wrapped callee costs a walk and no stack. */
function unwrapCallee(node: TsNode | null, language: Language): TsNode | null {
  let current = node
  while (current !== null) {
    const kids = current.namedChildren.filter((c) => c.type !== 'comment')
    let next: TsNode | undefined
    switch (current.type) {
      case 'parenthesized_expression':
        if (language === 'typescript' || language === 'javascript' || language === 'go') next = kids[0]
        break
      case 'non_null_expression':
      case 'as_expression':
      case 'satisfies_expression':
      case 'instantiation_expression':
        if (language === 'typescript' || language === 'javascript') next = kids[0]
        break
      case 'sequence_expression':
      case 'type_assertion':
        if (language === 'typescript' || language === 'javascript') next = kids[kids.length - 1]
        break
      case 'index_expression':
        if (language === 'go') next = current.childForFieldName('operand') ?? undefined
        break
    }
    if (next === undefined) return current
    current = next
  }
  return current
}

/** The name before the type arguments of a Go conversion to a generic type (`name[T](x)`, `pkg.Name[T](x)`), or null for a conversion to any other type. */
function goGenericConversionName(call: TsNode): string | null {
  const type = call.childForFieldName('type')
  if (type === null || type.type !== 'generic_type') return null
  const head = type.childForFieldName('type')
  if (head === null) return null
  if (head.type === 'type_identifier') return head.text
  if (head.type === 'qualified_type') return head.childForFieldName('name')?.text ?? null
  return null
}

function calleeName(call: TsNode, language: Language): string | null {
  switch (language) {
    case 'typescript':
    case 'javascript': {
      // Rendering `<Button />`, `<Button>..</Button>` or `<UI.Button>` uses the component the way a call does. Lowercase bare tags are intrinsic elements (`<div>`), never a binding in scope; a member tag is always a component, recorded under its last segment like a member call.
      if (call.type === 'jsx_self_closing_element' || call.type === 'jsx_opening_element') {
        const tag = call.childForFieldName('name')
        if (tag === null) return null
        if (tag.type === 'identifier') return /^[A-Z]/.test(tag.text) ? tag.text : null
        if (tag.type === 'member_expression') return tag.childForFieldName('property')?.text ?? null
        if (tag.type === 'nested_identifier') return lastSegment(tag.text)
        return null
      }
      if (call.type === 'new_expression') {
        const c = unwrapCallee(call.childForFieldName('constructor'), language)
        if (c === null) return null
        if (c.type === 'identifier') return c.text
        if (c.type === 'member_expression') return c.childForFieldName('property')?.text ?? null
        return null
      }
      const fn = unwrapCallee(call.childForFieldName('function'), language)
      if (fn === null) return null
      if (fn.type === 'identifier') return fn.text
      if (fn.type === 'member_expression') return fn.childForFieldName('property')?.text ?? null
      return null
    }
    case 'python': {
      const fn = call.childForFieldName('function')
      if (fn === null) return null
      if (fn.type === 'identifier') return fn.text
      if (fn.type === 'attribute') return fn.childForFieldName('attribute')?.text ?? null
      return null
    }
    case 'go': {
      // `name[T](x)` with a single argument is, to the grammar, a conversion of the generic type `name[T]`; it is also the one-argument call of a generic function, which the two are indistinguishable from without types. A conversion to any other type (`[]T(x)`, `int(x)`) names no callee.
      if (call.type === 'type_conversion_expression') return goGenericConversionName(call)
      const fn = unwrapCallee(call.childForFieldName('function'), language)
      if (fn === null) return null
      if (fn.type === 'identifier') return fn.text
      if (fn.type === 'selector_expression') return fn.childForFieldName('field')?.text ?? null
      return null
    }
    case 'rust': {
      if (call.type === 'macro_invocation') {
        const m = call.childForFieldName('macro')
        return m !== null ? lastSegment(m.text) : null
      }
      // `load::<Config>(path)`: the callee sits inside a generic_function node, whose `function` field is the path.
      let fn = call.childForFieldName('function')
      if (fn?.type === 'generic_function') fn = fn.childForFieldName('function')
      if (fn === null) return null
      if (fn.type === 'identifier') return fn.text
      if (fn.type === 'field_expression') return fn.childForFieldName('field')?.text ?? null
      if (fn.type === 'scoped_identifier') {
        return fn.childForFieldName('name')?.text ?? lastSegment(fn.text)
      }
      return null
    }
    case 'java': {
      // method_invocation and object_creation_expression both expose `name`/`type`.
      const n = call.childForFieldName('name') ?? call.childForFieldName('type')
      if (n === null) return null
      // `new Pair<>(a, b)` / `new ArrayList<String>()` carry a generic_type whose text includes the type arguments; its first named child is the type's own (possibly qualified) name.
      const named = n.type === 'generic_type' ? (n.namedChildren[0] ?? n) : n
      return lastSegment(named.text)
    }
    case 'c':
    case 'cpp': {
      // A `new` carries the constructed type on `type` rather than a callee on `function`, and it is a call in every sense the refs index cares about: TypeScript and Java have always recorded theirs.
      const fn = call.type === 'new_expression' ? call.childForFieldName('type') : call.childForFieldName('function')
      if (fn === null) return null
      return cppCalleeName(fn)
    }
    case 'ruby': {
      const m = call.childForFieldName('method')
      return m?.text ?? null
    }
    default:
      return null
  }
}

/** Bare-identifier "value position" usages of a name, scoped to `node` itself (not recursive -- the caller's own tree walk already visits every descendant, so this only needs to recognise the specific container shapes below whenever `node` happens to be one of them). A call-site walk alone (see extractRefs) misses a symbol that is used without being invoked directly -- passed as a callback (`arr.map(myHelperFunction)`), assigned to a binding (`const x = myHelperFunction`), or stored as an object-literal value (`{ onClick: myHelperFunction }`). Those reads are real usages: `dead` should not flag the symbol as unreferenced, and `refs`/`callers` should surface them. Scoped to TypeScript/JavaScript/Python (the languages in REF_LANGUAGES with directly analogous grammar shapes for these three patterns); Go/Rust/Java/C/C++/Ruby keep call-site-only extraction for now. Deliberately narrow: only a bare `identifier` sitting directly in one of these three field positions counts. A nested expression (`a.b`, `a + b`, a call result, a string/comment) never matches, since tree-sitter already gives those their own distinct node types -- this needs no separate string/comment-stripping pass the way a regex-based extractor would. */
// Wrappers that change a value's type or grouping without changing which binding it names, so `const a = h as X` still references h. Every branch below matched a bare `identifier` child only, which meant one of these in between silently dropped the reference and left the symbol looking unused.
const VALUE_WRAPPER_TYPES = new Set([
  'parenthesized_expression',
  'as_expression',
  'satisfies_expression',
  'non_null_expression',
  'type_assertion',
  'instantiation_expression',
  'await_expression',
  'unary_expression',
  // Python spells this as a bare `await` rather than with an `_expression` suffix.
  'await',
])

/** The bare identifier a value position names, peeling any type-only or grouping wrappers around it, or null when the value is anything else (a call, a literal, an arrow function). */
function unwrapValueIdentifier(node: TsNode | null | undefined): TsNode | null {
  if (node === null || node === undefined) return null
  if (node.type === 'identifier') return node
  // Recursing only through wrapper types is what keeps this from wandering into unrelated subtrees: a type_assertion's own type_arguments child is not a wrapper, so it yields null rather than offering up a type name as if it were a value.
  if (!VALUE_WRAPPER_TYPES.has(node.type)) return null
  for (const child of node.namedChildren) {
    const inner = unwrapValueIdentifier(child)
    if (inner !== null) return inner
  }
  return null
}

/** True when the call names a method on a receiver (`a.b()`, `a.b::<T>()`, `x.m()`, `new ns.C()`), as opposed to a bare or path-qualified name. */
function isMemberCall(call: TsNode, language: Language): boolean {
  switch (language) {
    case 'typescript':
    case 'javascript': {
      const target = call.type === 'new_expression' ? unwrapCallee(call.childForFieldName('constructor'), language) : call.type.startsWith('jsx_') ? call.childForFieldName('name') : unwrapCallee(call.childForFieldName('function'), language)
      return target?.type === 'member_expression'
    }
    case 'python':
      return call.childForFieldName('function')?.type === 'attribute'
    case 'go':
      if (call.type === 'type_conversion_expression') return call.childForFieldName('type')?.childForFieldName('type')?.type === 'qualified_type'
      return unwrapCallee(call.childForFieldName('function'), language)?.type === 'selector_expression'
    case 'rust': {
      let fn = call.childForFieldName('function')
      if (fn?.type === 'generic_function') fn = fn.childForFieldName('function')
      return fn?.type === 'field_expression'
    }
    case 'c':
    case 'cpp':
      return call.childForFieldName('function')?.type === 'field_expression'
    case 'java':
      return call.type === 'method_invocation' && call.childForFieldName('object') !== null
    case 'ruby':
      return call.childForFieldName('receiver') !== null
    default:
      return false
  }
}

/** Rust keywords a token tree can spell as plain identifiers; one followed by a parenthesis opens a condition or pattern, never a call. */
const RUST_TOKEN_KEYWORDS = new Set(['if', 'while', 'match', 'for', 'in', 'return', 'let', 'as', 'else', 'loop', 'mut', 'ref', 'move', 'fn', 'impl', 'dyn', 'where', 'unsafe', 'async', 'await', 'break', 'continue', 'use', 'pub', 'struct', 'enum', 'trait', 'type', 'const', 'static', 'mod', 'crate', 'self', 'super', 'Self'])

/** Identifiers in a Rust macro's token tree that are called: a name directly followed by a parenthesized token tree. The grammar leaves macro arguments as raw tokens, so no call_expression exists inside `assert_eq!(judge(1), 2)`. A nested macro name has a `!` between it and its tree, so it is never adjacent and never counted. */
function rustMacroCalls(node: TsNode): TsNode[] {
  if (node.type !== 'token_tree') return []
  const result: TsNode[] = []
  const kids = node.namedChildren
  for (let i = 0; i + 1 < kids.length; i++) {
    const name = kids[i]
    const args = kids[i + 1]
    if (name === undefined || args === undefined) continue
    if (name.type !== 'identifier' || args.type !== 'token_tree' || !args.text.startsWith('(')) continue
    if (RUST_TOKEN_KEYWORDS.has(name.text)) continue
    if (name.endPosition.row !== args.startPosition.row || name.endPosition.column !== args.startPosition.column) continue
    result.push(name)
  }
  return result
}

/** Records `node` as a reference when it resolves to a bare identifier, wrappers included. */
function pushValueIdentifier(result: TsNode[], node: TsNode | null | undefined): void {
  const identifier = unwrapValueIdentifier(node)
  if (identifier !== null) result.push(identifier)
}

function valueRefIdentifiers(node: TsNode, language: Language): TsNode[] {
  const isJs = language === 'typescript' || language === 'javascript'
  const isPy = language === 'python'
  if (!isJs && !isPy) return []

  const result: TsNode[] = []

  // Direct call/constructor argument passed by bare name: arr.map(myHelperFunction).
  if ((isJs && node.type === 'arguments') || (isPy && node.type === 'argument_list')) {
    for (const child of node.namedChildren) {
      pushValueIdentifier(result, child)
    }
  }

  // Python keyword argument bound to an existing name: foo(on_first_page=myHelperFunction). argument_list's namedChildren case above only matches a bare `identifier` child, so a keyword argument's nested value (a keyword_argument node's `value` field) is otherwise never walked.
  if (isPy && node.type === 'keyword_argument') {
    const value = node.childForFieldName('value')
    pushValueIdentifier(result, value)
  }

  // Logical/nullish fallback operand bound to an existing name: const fn = override ?? myHelperFunction, or a fallback called directly: (override ?? myHelperFunction)(x). Restricted to ??/||/&& -- the "pick one of two possible values" idiom this mirrors the ternary/ assignment cases above -- rather than every binary operator, to avoid pulling in unrelated comparison/arithmetic operands.
  if (isJs && node.type === 'binary_expression') {
    const operator = node.childForFieldName('operator')?.text
    if (operator === '??' || operator === '||' || operator === '&&') {
      const left = node.childForFieldName('left')
      const right = node.childForFieldName('right')
      pushValueIdentifier(result, left)
      pushValueIdentifier(result, right)
    }
  }

  // Assignment of an existing binding to a variable: const x = myHelperFunction / x = myHelperFunction. Arrow/function-expression values are handled separately by scopeName() as a new scope, not a reference to an existing one, so they're excluded here by only matching a plain `identifier` value.
  if (isJs && (node.type === 'variable_declarator' || node.type === 'assignment_expression')) {
    const value = node.childForFieldName(node.type === 'variable_declarator' ? 'value' : 'right')
    pushValueIdentifier(result, value)
  }
  if (isPy && node.type === 'assignment') {
    const value = node.childForFieldName('right')
    pushValueIdentifier(result, value)
  }

  // Object-literal value bound to an existing name: { onClick: myHelperFunction }.
  if (isJs && node.type === 'pair') {
    const value = node.childForFieldName('value')
    pushValueIdentifier(result, value)
  }

  // Default parameter value bound to an existing name: function f(cb = myHelperFunction) {}, or with a type annotation: function f(cb: () => void = myHelperFunction) {}. Both parse to a required_parameter/optional_parameter node with a `value` field, independent of whether a `type` field is also present.
  if (isJs && (node.type === 'required_parameter' || node.type === 'optional_parameter')) {
    const value = node.childForFieldName('value')
    pushValueIdentifier(result, value)
  }

  // Array-literal element bound to an existing name: const handlers = [myHelperFunction, other]. JS `array` and Python `list` both expose their elements as plain namedChildren, no field name. Python tuples and sets expose elements the same way as a list. Their assignment-target lookalikes are distinct node types (pattern_list, tuple_pattern), so a name being written rather than read is not picked up here.
  if ((isJs && node.type === 'array') || (isPy && (node.type === 'list' || node.type === 'tuple' || node.type === 'set'))) {
    for (const child of node.namedChildren) {
      pushValueIdentifier(result, child)
    }
  }

  // Ternary/conditional branch bound to an existing name: const fn = cond ? myHelperFunction : other, or Python's `myHelperFunction if cond else other`. Only the two chosen-value branches are value positions -- the condition itself is a predicate, not a candidate value, so it's excluded.
  if (isJs && node.type === 'ternary_expression') {
    const consequence = node.childForFieldName('consequence')
    const alternative = node.childForFieldName('alternative')
    pushValueIdentifier(result, consequence)
    pushValueIdentifier(result, alternative)
  }
  if (isPy && node.type === 'conditional_expression' && node.namedChildren.length === 3) {
    const consequence = node.namedChildren[0]
    const alternative = node.namedChildren[2]
    pushValueIdentifier(result, consequence)
    pushValueIdentifier(result, alternative)
  }

  // Class field initializer bound to an existing name: class C { handler = myHelperFunction }. Python's equivalent (a class-body assignment) is already covered by the `assignment` case above. TypeScript spells this node public_field_definition and JavaScript spells it field_definition; loadGrammar loads two separate grammar modules, so matching only the TypeScript name skipped every .js file outright.
  if (isJs && (node.type === 'public_field_definition' || node.type === 'field_definition')) {
    const value = node.childForFieldName('value')
    pushValueIdentifier(result, value)
  }

  // Bare-identifier return: return myHelperFunction. Neither grammar names this a field, so it's only walked when the return statement has exactly one named child (avoids matching e.g. a Python bare `return` with no value, which has zero).
  if (node.type === 'return_statement' && node.namedChildren.length === 1) {
    const value = node.namedChildren[0]
    pushValueIdentifier(result, value)
  }

  // Destructuring default bound to an existing name: const [cb = myHelperFunction] = arr, or const { cb = myHelperFunction } = opts. Both array- and object-pattern defaults expose the fallback value via a `right` field.
  if (isJs && (node.type === 'assignment_pattern' || node.type === 'object_assignment_pattern')) {
    const value = node.childForFieldName('right')
    pushValueIdentifier(result, value)
  }

  // Template-literal interpolation of an existing name: `value: ${myHelperFunction}`. The substitution wraps its expression as a single namedChild with no field name.
  if (isJs && node.type === 'template_substitution' && node.namedChildren.length === 1) {
    const value = node.namedChildren[0]
    pushValueIdentifier(result, value)
  }

  // Base class named in an extends clause: class Impl extends Base {}, or a member-expression base like class Impl extends ns.Base {} (captures the object, `ns`). Unlike Python, whose base list is an `argument_list` already matched above, JS/TS wraps the extends target in its own class_heritage/extends_clause nodes with no field name -- so it's otherwise never walked, and every base class permanently false-positives as a zero-ref dead symbol. The wrapper differs by grammar: TypeScript nests class_heritage > extends_clause > base, while JavaScript puts the base directly under class_heritage with no extends_clause at all. Matching both is safe rather than double-counting, because on the TypeScript side class_heritage's first named child is the extends_clause itself, which is neither an identifier nor a member_expression and so contributes nothing. Shorthand object property: const handlers = { myHelperFunction }. The name is the whole node rather than an `identifier` child of a `pair`, so the pair branch above never sees it.
  if (isJs && node.type === 'object') {
    for (const child of node.namedChildren) {
      if (child.type === 'shorthand_property_identifier') result.push(child)
    }
  }

  // Handler or child named in braces: <button onClick={handleClick}>{label}</button>. A member name such as {props.onSave} is a member_expression and stays unrecorded, as everywhere else in this function.
  if (isJs && node.type === 'jsx_expression') pushValueIdentifier(result, node.namedChildren[0])

  // Decorator applied by bare name: @myDecorator above a class, method or def. A decorator called with arguments (@myDecorator(x)) is a call_expression and is already recorded as a call.
  if (node.type === 'decorator') pushValueIdentifier(result, node.namedChildren[0])

  // Python dictionary value: CALLBACKS = {'key': my_helper_function}. Python spells this `pair` too, but the pair branch above is JavaScript-only.
  if (isPy && node.type === 'pair') pushValueIdentifier(result, node.childForFieldName('value'))

  // Python f-string interpolation: f'{my_helper_function}', the counterpart of the JavaScript template_substitution case above.
  if (isPy && node.type === 'interpolation') pushValueIdentifier(result, node.childForFieldName('expression'))

  // Augmented assignment of an existing binding: cur ||= myHelperFunction, or Python's cur += my_helper_function. Only the right side is a value position; the left is the target being written.
  if (isJs && node.type === 'augmented_assignment_expression') pushValueIdentifier(result, node.childForFieldName('right'))
  if (isPy && node.type === 'augmented_assignment') pushValueIdentifier(result, node.childForFieldName('right'))

  // Comma expression: const b = (0, myHelperFunction). Handled as a container rather than as a wrapper because both operands are read, so unwrapping to a single value would record the first and drop the rest.
  if (isJs && node.type === 'sequence_expression') {
    for (const child of node.namedChildren) pushValueIdentifier(result, child)
  }

  // Spread of an existing binding: { ...myHelperFunction }, [ ...myHelperFunction ], and Python's [*xs] / {**kw}. The container branches above look at their direct children, and a spread wraps the name in a node of its own.
  if (isJs && node.type === 'spread_element') pushValueIdentifier(result, node.namedChildren[0])
  if (isPy && (node.type === 'list_splat' || node.type === 'dictionary_splat')) pushValueIdentifier(result, node.namedChildren[0])

  // Computed object key: { [myHelperFunction]: 1 }. The key half of a pair, which the pair branch above ignores in favour of the value.
  if (isJs && node.type === 'computed_property_name') pushValueIdentifier(result, node.namedChildren[0])

  // Comprehension body: [my_helper_function(x) for x in values] and its set and generator forms. A dictionary comprehension holds a `pair` instead, which the Python pair branch above already covers.
  if (isPy && (node.type === 'list_comprehension' || node.type === 'set_comprehension' || node.type === 'generator_expression')) {
    pushValueIdentifier(result, node.namedChildren[0])
  }

  // The thing a comprehension iterates over: [x for x in my_helper_function]. The loop variable on the left is a binding being introduced, not a reference, so only the right side counts.
  if (isPy && node.type === 'for_in_clause') pushValueIdentifier(result, node.childForFieldName('right'))

  // Lambda body bound to an existing name: cb = lambda: my_helper_function. The body field is present whether or not the lambda declares parameters.
  if (isPy && node.type === 'lambda') pushValueIdentifier(result, node.childForFieldName('body'))

  // Yielded by bare name: yield myHelperFunction. Needs a branch of its own rather than a place in the wrapper set above, because a yield is usually a statement in its own right and so sits in no value position for the unwrapping to be reached from.
  if (isJs && node.type === 'yield_expression') pushValueIdentifier(result, node.namedChildren[0])
  if (isPy && node.type === 'yield') pushValueIdentifier(result, node.namedChildren[0])

  // Raised by bare name: raise my_error_class. A statement rather than a value position, so no branch above reaches it.
  if (isPy && node.type === 'raise_statement') pushValueIdentifier(result, node.namedChildren[0])

  // Deliberately not handled: `export default myHelperFunction` and `export { myHelperFunction }`. Both are genuine mentions, but counting them would make every exported symbol look referenced by its own export statement, which is precisely the signal `dead` exists to report.
  if (isJs && (node.type === 'extends_clause' || node.type === 'class_heritage')) {
    const base = node.namedChildren[0]
    if (base !== undefined) {
      if (base.type === 'identifier') result.push(base)
      else if (base.type === 'member_expression') {
        const object = base.childForFieldName('object')
        if (object !== null && object.type === 'identifier') result.push(object)
      }
    }
  }

  return result
}

// Ruby scopes. A `def`, class, module or the file itself starts a fresh set of local variables; a block or lambda reads the enclosing set as well as its own.
const RUBY_FRESH_SCOPES: ReadonlySet<string> = new Set(['program', 'method', 'singleton_method', 'class', 'singleton_class', 'module'])
const RUBY_BLOCK_SCOPES: ReadonlySet<string> = new Set(['block', 'do_block', 'lambda'])

interface RubyScope {
  vars: Set<string>
  inherits: boolean
}

// Ruby 3.4's implicit block parameter and the numbered ones, which are never method calls.
const RUBY_IMPLICIT_PARAM = /^(?:it|_[1-9])$/

function sameNode(a: TsNode | null, b: TsNode): boolean {
  return a !== null && a.type === b.type && a.startPosition.row === b.startPosition.row && a.startPosition.column === b.startPosition.column && a.endPosition.column === b.endPosition.column
}

function rubyIsLocal(scopes: readonly RubyScope[], name: string): boolean {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i]!
    if (scope.vars.has(name)) return true
    if (!scope.inherits) return false
  }
  return false
}

/** What a Ruby `identifier` node is. tree-sitter-ruby gives a local variable, a parameter and a method called with no receiver and no parentheses (`header` on a line of its own) the same node type, so the position decides: a declaration binds a local, a skip is a name that is not a use (the `def` name, the callee of a `call`, which `calleeName` already records), and a use is a local read or a bare method call. */
function rubyIdentifierRole(node: TsNode): 'declare' | 'skip' | 'use' {
  const parent = node.parent
  if (parent === null) return 'use'
  const t = parent.type
  if (t === 'method' || t === 'singleton_method') return sameNode(parent.childForFieldName('name'), node) ? 'skip' : 'use'
  if (t === 'call') return sameNode(parent.childForFieldName('method'), node) ? 'skip' : 'use'
  if (t === 'alias' || t === 'undef' || t === 'scope_resolution') return 'skip'
  if (t.endsWith('_parameters') || t === 'destructured_parameter') return 'declare'
  if (t.endsWith('_parameter')) return sameNode(parent.childForFieldName('name'), node) ? 'declare' : 'use'
  if (t === 'assignment' || t === 'operator_assignment') return sameNode(parent.childForFieldName('left'), node) ? 'declare' : 'use'
  if (t === 'left_assignment_list' || t === 'rest_assignment' || t === 'destructured_left_assignment' || t === 'exception_variable') return 'declare'
  if (t === 'for') return sameNode(parent.childForFieldName('pattern'), node) ? 'declare' : 'use'
  if (t === 'in_clause') return sameNode(parent.childForFieldName('pattern'), node) ? 'declare' : 'use'
  if (t.endsWith('_pattern')) return 'declare'
  return 'use'
}

// Node types that open a function scope in the languages whose value uses are recorded.
const FUNCTION_SCOPE_TYPES: ReadonlySet<string> = new Set(['function_declaration', 'function_expression', 'function', 'generator_function', 'generator_function_declaration', 'arrow_function', 'method_definition', 'function_definition', 'lambda'])
// Nested declarations whose name is bound in the function around them.
const NAMED_DECLARATION_TYPES: ReadonlySet<string> = new Set(['function_declaration', 'generator_function_declaration', 'function_definition'])
// Pattern nodes that only hold other patterns.
const PATTERN_CONTAINER_TYPES: ReadonlySet<string> = new Set(['object_pattern', 'array_pattern', 'rest_pattern', 'list_splat_pattern', 'dictionary_splat_pattern', 'tuple_pattern', 'list_pattern', 'pattern_list', 'as_pattern_target', 'formal_parameters', 'parameters', 'lambda_parameters'])
// Pattern nodes whose bound name sits in one field, the rest being a type or a default value.
const PATTERN_NAME_FIELD: ReadonlyMap<string, string> = new Map([['required_parameter', 'pattern'], ['optional_parameter', 'pattern'], ['assignment_pattern', 'left'], ['default_parameter', 'name'], ['typed_default_parameter', 'name'], ['pair_pattern', 'value']])
// Nodes that bind the name or pattern in one field for the function around them, outside a parameter list.
const BINDING_FIELD: ReadonlyMap<string, string> = new Map([['variable_declarator', 'name'], ['catch_clause', 'parameter'], ['assignment', 'left'], ['for_statement', 'left'], ['for_in_statement', 'left'], ['for_in_clause', 'left'], ['named_expression', 'name'], ['as_pattern', 'alias']])

/** Pushes the names a binding pattern introduces onto `into`: an identifier, a destructuring or a parameter with a type or default. */
function patternNames(start: TsNode | null, into: string[]): void {
  const todo: TsNode[] = start === null ? [] : [start]
  for (let node = todo.pop(); node !== undefined; node = todo.pop()) {
    const field = PATTERN_NAME_FIELD.get(node.type)
    if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') into.push(node.text)
    else if (field !== undefined) {
      const inner = node.childForFieldName(field)
      if (inner !== null) todo.push(inner)
    } else if (node.type === 'typed_parameter') {
      const first = node.namedChildren[0]
      if (first !== undefined) todo.push(first)
    } else if (PATTERN_CONTAINER_TYPES.has(node.type)) for (const child of node.namedChildren) todo.push(child)
  }
}

/** The names a function binds for itself: its parameters and what its body declares, nested functions excluded, so each node is visited by one function only and the whole file stays linear. A nested function's own name is bound here. */
function functionBoundNames(fn: TsNode): string[] {
  const names: string[] = []
  patternNames(fn.childForFieldName('parameters'), names)
  patternNames(fn.childForFieldName('parameter'), names)
  const outer = new Set<string>()
  const todo: TsNode[] = [...fn.namedChildren]
  for (let node = todo.pop(); node !== undefined; node = todo.pop()) {
    if (FUNCTION_SCOPE_TYPES.has(node.type)) {
      if (NAMED_DECLARATION_TYPES.has(node.type)) names.push(node.childForFieldName('name')?.text ?? '')
      continue
    }
    if (node.type === 'global_statement' || node.type === 'nonlocal_statement') for (const child of node.namedChildren) outer.add(child.text)
    if (node.type === 'class_declaration' || node.type === 'class_definition') names.push(node.childForFieldName('name')?.text ?? '')
    const field = BINDING_FIELD.get(node.type)
    if (field !== undefined) patternNames(node.childForFieldName(field), names)
    for (const child of node.namedChildren) todo.push(child)
  }
  return outer.size === 0 ? names : names.filter((name) => !outer.has(name))
}

/** Python scopes whose imports are local to them, so the file-level alias map never descends into a function or class body. */
const PYTHON_IMPORT_BARRIERS = new Set(['function_definition', 'class_definition', 'decorated_definition', 'lambda'])

/** The (local name, exported name) pairs a destructuring of a dynamic import or require renames: `const { registerSystemCommands: register } = await import(specifier)` gives ['register', 'registerSystemCommands']. Only a pattern whose value is such a call counts, so `const { a: b } = obj` is left alone; a shorthand member is not renamed and a nested pattern names no single binding. */
function renamedImportPairs(declarator: TsNode): Array<[string, string]> {
  const pattern = declarator.childForFieldName('name')
  if (pattern === null || pattern.type !== 'object_pattern') return []
  let value = declarator.childForFieldName('value')
  while (value !== null && VALUE_WRAPPER_TYPES.has(value.type)) value = value.namedChildren.find((c) => c.type !== 'comment') ?? null
  if (value === null || value.type !== 'call_expression') return []
  const callee = value.childForFieldName('function')
  if (callee === null || !(callee.type === 'import' || (callee.type === 'identifier' && callee.text === 'require'))) return []
  const pairs: Array<[string, string]> = []
  for (const member of pattern.namedChildren) {
    if (member.type !== 'pair_pattern') continue
    const key = member.childForFieldName('key')
    let local = member.childForFieldName('value')
    if (local?.type === 'assignment_pattern') local = local.childForFieldName('left')
    if (key === null || local === null || local.type !== 'identifier' || key.type !== 'property_identifier' || key.text === local.text) continue
    pairs.push([local.text, key.text])
  }
  return pairs
}

/** Local name -> imported name for every aliased import of a file: TS/JS `import { store as snapshotStore }` (top-level statements), Python `from m import store as s` (outside function and class bodies) and Rust `use m::store as s` (also inside a `{ }` list). Python `import m as n` needs nothing: `n.store()` already records `store`. A use of the local name is a reference to the imported symbol, which a row recorded under the local name alone never reaches. */
function importAliases(root: TsNode, language: Language): Map<string, string> {
  const aliases = new Map<string, string>()
  const add = (imported: TsNode | null, local: TsNode | null): void => {
    if (imported === null || local === null) return
    const name = lastSegment(imported.text)
    if (name !== local.text) aliases.set(local.text, name)
  }
  const collectTsJs = (node: TsNode): void => {
    if (node.type === 'import_specifier') {
      const imported = node.childForFieldName('name')
      add(imported !== null && imported.type === 'identifier' ? imported : null, node.childForFieldName('alias'))
      return
    }
    for (const child of node.namedChildren) collectTsJs(child)
  }
  const collectRust = (node: TsNode): void => {
    if (node.type === 'use_as_clause') {
      add(node.childForFieldName('path'), node.childForFieldName('alias'))
      return
    }
    for (const child of node.namedChildren) collectRust(child)
  }
  const collectPython = (node: TsNode): void => {
    if (PYTHON_IMPORT_BARRIERS.has(node.type)) return
    if (node.type === 'import_from_statement') {
      for (const child of node.namedChildren) {
        if (child.type === 'aliased_import') add(child.childForFieldName('name'), child.childForFieldName('alias'))
      }
      return
    }
    for (const child of node.namedChildren) collectPython(child)
  }
  for (const child of root.namedChildren) {
    if ((language === 'typescript' || language === 'javascript') && child.type === 'import_statement') collectTsJs(child)
    else if (language === 'rust' && child.type === 'use_declaration') collectRust(child)
    else if (language === 'python') collectPython(child)
  }
  return aliases
}

/** The top-level default imports of a TypeScript or JavaScript file (a default name alone, or beside a braced list): the local identifier node and the module specifier. Only a relative specifier counts, since a package or a path alias names no file the exporting side can be matched to. */
function defaultImports(root: TsNode): Array<{ node: TsNode; spec: string }> {
  const found: Array<{ node: TsNode; spec: string }> = []
  for (const statement of root.namedChildren) {
    if (statement.type !== 'import_statement') continue
    const source = statement.childForFieldName('source')
    const clause = statement.namedChildren.find((c) => c.type === 'import_clause')
    const local = clause?.namedChildren.find((c) => c.type === 'identifier')
    if (source === null || local === undefined) continue
    const spec = source.text.slice(1, -1)
    if (spec.startsWith('.')) found.push({ node: local, spec })
  }
  return found
}

/** Every name the file's top-level imports bring in (a TypeScript or JavaScript import, a Python from-import, a Rust use), over-approximated by the identifiers of the import, minus a Python module path. */
function importedNames(root: TsNode, language: Language): Set<string> {
  const names = new Set<string>()
  const importType = language === 'python' ? 'import_from_statement' : language === 'rust' ? 'use_declaration' : language === 'typescript' || language === 'javascript' ? 'import_statement' : ''
  if (importType === '') return names
  const stack: TsNode[] = root.namedChildren.filter((child) => child.type === importType)
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.parent?.type === 'import_from_statement' && node.parent.childForFieldName('module_name')?.startIndex === node.startIndex) continue
    if (node.type === 'identifier') names.add(node.text)
    for (const child of node.namedChildren) stack.push(child)
  }
  return names
}

/** Walk a tree-sitter tree collecting call-site and value-position references. Maintains a stack of enclosing scope names (functions / methods / classes) so each reference records its innermost enclosing symbol in `context` -- the data `refs --callers` groups on. References are deduplicated per (name, line) and single-character / builtin callees are dropped to keep the index focused. */
export function extractRefs(root: TsNode, filePath: string, language: Language): RefEntry[] {
  const out: RefEntry[] = []
  const seen = new Set<string>()
  const callTypes = CALL_TYPES_BY_LANG.get(language) ?? EMPTY_STRING_SET
  const noise =
    language === 'javascript'
      ? JS_NOISE
      : (REF_NOISE_BY_LANG.get(language) ?? EMPTY_STRING_SET)
  const stack: string[] = []
  const rubyScopes: RubyScope[] = []
  // Local name -> imported name, so a use of the local alias also records the symbol it imports.
  const aliases = importAliases(root, language)
  // Local name -> module specifier of a default import: the exporting file's text is not read here, so each use is stored under the specifier and the query that names the file finds them.
  const defaultSpecs = new Map<string, string>()
  const definedNames = new Set<string>()
  const deferredNoise: Array<Omit<RefEntry, 'filePath'>> = []

  const record = (name: string, node: TsNode, member = false): void => {
    recordName(name, node, member)
    const spec = member ? undefined : defaultSpecs.get(name)
    if (spec !== undefined && !boundNames.has(name)) recordName(DEFAULT_IMPORT_ROW_PREFIX + spec, node)
    // A member name is looked up on its receiver, never in the file's scope, so it cannot be the import's local alias.
    const imported = member ? undefined : aliases.get(name)
    if (imported !== undefined) recordName(imported, node)
  }

  // The noise list names bare builtins; a member call (`cache.set(k)`, `b.delete(k)`) is a call to someone's method, so only its one-character names are dropped.
  const recordName = (name: string, node: TsNode, member = false): void => {
    if (name.length <= 1) return
    if (!member && noise.has(name)) {
      // Rust's list names macros, so only a macro invocation is noise; in any other language a bare call of a listed name is kept for the pass after the walk, which records it when the file defines or imports that name.
      if (language !== 'rust') {
        deferredNoise.push({ name, line: node.startPosition.row + 1, col: node.startPosition.column, context: stack.length > 0 ? (stack[stack.length - 1] ?? '') : '' })
        return
      }
      if (node.type === 'macro_invocation') return
    }
    pushRow(name, node.startPosition.row + 1, node.startPosition.column, stack.length > 0 ? (stack[stack.length - 1] ?? '') : '')
  }

  const pushRow = (name: string, line: number, col: number, context: string): void => {
    const key = `${name}\0${line}\0${context}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ filePath, name, line, col, context })
  }

  if (language === 'typescript' || language === 'javascript') {
    for (const { node, spec } of defaultImports(root)) {
      defaultSpecs.set(node.text, spec)
      pushRow(DEFAULT_IMPORT_ROW_PREFIX + spec, node.startPosition.row + 1, node.startPosition.column, '')
    }
  }

  // Renamed destructurings of a dynamic import or require found while walking: a use that comes before its declaration in the text was recorded under the local name only, so the pass after the walk gives it the exported name too.
  const lateAliases: Array<[string, string]> = []

  // An explicit list of nodes, not recursion, so a deep expression cannot overflow the call stack; a node's exit entry comes off after its last descendant, so scope pops keep the recursive order.
  type Pending = { node: TsNode; enclosing: string | null; rubyScoped: boolean } | { exit: true; enclosing: string | null; rubyScoped: boolean; bound: string[] }
  const pending: Pending[] = []
  // The names the functions around the node being visited bind, with how many of them bind each, so a use is judged in one lookup however deep the nesting.
  const boundNames = new Map<string, number>()
  const isLocalScoped = language === 'typescript' || language === 'javascript' || language === 'python'

  const visit = (node: TsNode): void => {
    const enclosing = scopeName(node, language)
    if (enclosing !== null && enclosing !== '') {
      stack.push(enclosing)
      definedNames.add(enclosing)
    }

    let rubyScoped = false
    if (language === 'ruby') {
      rubyScoped = RUBY_FRESH_SCOPES.has(node.type) || RUBY_BLOCK_SCOPES.has(node.type)
      if (rubyScoped) rubyScopes.push({ vars: new Set(), inherits: RUBY_BLOCK_SCOPES.has(node.type) })
      visitRubyBinding(node)
    }

    if (node.type === 'variable_declarator' && (language === 'typescript' || language === 'javascript')) {
      for (const [local, imported] of renamedImportPairs(node)) {
        if (aliases.has(local)) continue
        aliases.set(local, imported)
        lateAliases.push([local, imported])
      }
    }

    if (callTypes.has(node.type)) {
      const callee = calleeName(node, language)
      if (callee !== null) record(callee, node, isMemberCall(node, language))
    }

    // A value use of a name the function around it binds is that local, not a use of a project function of the same name; a call of it is still recorded above.
    const bound = isLocalScoped && FUNCTION_SCOPE_TYPES.has(node.type) ? functionBoundNames(node) : []
    for (const name of bound) boundNames.set(name, (boundNames.get(name) ?? 0) + 1)
    for (const idNode of valueRefIdentifiers(node, language)) {
      if (!boundNames.has(idNode.text)) record(idNode.text, idNode)
    }

    if (language === 'rust') {
      for (const idNode of rustMacroCalls(node)) record(idNode.text, idNode)
    }

    pending.push({ exit: true, enclosing, rubyScoped, bound })
    const children = node.namedChildren
    for (let i = children.length - 1; i >= 0; i--) pending.push({ node: children[i]!, enclosing: null, rubyScoped: false })
  }

  // Ruby: bind the locals a node declares, and record an identifier that is a bare method call (not a local) as a call-site reference.
  const visitRubyBinding = (node: TsNode): void => {
    const scope = rubyScopes[rubyScopes.length - 1]
    if (scope === undefined) return
    if (node.type === 'keyword_pattern' && node.childForFieldName('value') === null) {
      const key = node.childForFieldName('key')
      if (key !== null) scope.vars.add(key.text)
      return
    }
    if (node.type !== 'identifier') return
    const role = rubyIdentifierRole(node)
    if (role === 'declare') scope.vars.add(node.text)
    else if (role === 'use' && !RUBY_IMPLICIT_PARAM.test(node.text) && !rubyIsLocal(rubyScopes, node.text)) record(node.text, node)
  }

  pending.push({ node: root, enclosing: null, rubyScoped: false })
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if ('exit' in item) {
      if (item.rubyScoped) rubyScopes.pop()
      for (const name of item.bound) {
        const left = (boundNames.get(name) ?? 1) - 1
        if (left > 0) boundNames.set(name, left)
        else boundNames.delete(name)
      }
      if (item.enclosing !== null && item.enclosing !== '') stack.pop()
    } else visit(item.node)
  }
  if (deferredNoise.length > 0) {
    const imported = importedNames(root, language)
    for (const row of deferredNoise) {
      if (definedNames.has(row.name) || imported.has(row.name)) pushRow(row.name, row.line, row.col, row.context)
    }
  }
  if (lateAliases.length > 0) {
    const importedByLocal = new Map(lateAliases)
    for (const row of out.slice()) {
      const imported = importedByLocal.get(row.name)
      if (imported !== undefined && imported.length > 1 && !noise.has(imported)) pushRow(imported, row.line, row.col, row.context)
    }
  }
  return out
}
