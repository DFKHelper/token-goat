import { describe, expect, it, vi } from 'vitest';
import { outlineJson, formatJsonOutline, parseJsonPath, evalJsonPath, queryJson, jsonType } from '../src/json_query.js';
import { loadConfig } from '../src/config.js';
import type * as ConfigModule from '../src/config.js';

// Pass-through spy: the real loader still runs, so the count can be read without changing what it returns.
vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  return { ...actual, loadConfig: vi.fn(actual.loadConfig) };
});

const PEOPLE = {
  items: [
    { id: 1, name: 'Alice', status: 'active', tags: ['a', 'b'] },
    { id: 2, name: 'Bob', status: 'inactive', tags: [] },
    { id: 3, name: 'Carol', status: 'active', tags: ['c'] },
  ],
};

describe('jsonType', () => {
  it('classifies null, arrays, and objects distinctly from typeof', () => {
    expect(jsonType(null)).toBe('null');
    expect(jsonType([1, 2])).toBe('array');
    expect(jsonType({ a: 1 })).toBe('object');
    expect(jsonType('x')).toBe('string');
    expect(jsonType(1)).toBe('number');
    expect(jsonType(true)).toBe('boolean');
  });
});

describe('outlineJson', () => {
  it('summarizes an array of objects with element count, dominant type, and merged key shape', () => {
    const outline = outlineJson(PEOPLE.items);
    expect(outline.kind).toBe('array');
    if (outline.kind !== 'array') throw new Error('unreachable');
    expect(outline.length).toBe(3);
    expect(outline.elementType).toBe('object');
    expect(outline.sampleKeys).toEqual(
      expect.arrayContaining([
        { name: 'id', type: 'number' },
        { name: 'name', type: 'string' },
        { name: 'status', type: 'string' },
        { name: 'tags', type: 'array', size: 2 },
      ]),
    );
    expect(outline.heterogeneous).toBe(false);
  });

  it('flags heterogeneous shape when sampled elements have different key sets', () => {
    const outline = outlineJson([{ a: 1, b: 2 }, { a: 1, c: 3 }]);
    expect(outline.kind).toBe('array');
    if (outline.kind !== 'array') throw new Error('unreachable');
    expect(outline.heterogeneous).toBe(true);
    expect(outline.sampleKeys?.map((f) => f.name).sort()).toEqual(['a', 'b', 'c']);
  });

  it('does not leak Object.prototype members when locating a sampled key\'s owner', () => {
    // The first element genuinely owns a key named `toString` (a real, if unusual, JSON key). The second element has no own `toString` key at all. Locating the "owner" of `toString` via `k in el` walks the prototype chain, so the second element (which merely inherits Object.prototype.toString) would be misreported as owning it -- summarizing the built-in function instead of `undefined`.
    const outline = outlineJson([{ other: 1 }, { toString: 'real-value' }]);
    expect(outline.kind).toBe('array');
    if (outline.kind !== 'array') throw new Error('unreachable');
    const toStringField = outline.sampleKeys?.find((f) => f.name === 'toString');
    expect(toStringField).toEqual({ name: 'toString', type: 'string' });
  });

  it('reports an array of scalars with elementType set and no sampleKeys', () => {
    const outline = outlineJson([1, 2, 3]);
    expect(outline.kind).toBe('array');
    if (outline.kind !== 'array') throw new Error('unreachable');
    expect(outline.elementType).toBe('number');
    expect(outline.sampleKeys).toBeUndefined();
  });

  it('reports mixed elementType for an array with heterogeneous primitive types', () => {
    const outline = outlineJson([1, 'two', true]);
    expect(outline.kind).toBe('array');
    if (outline.kind !== 'array') throw new Error('unreachable');
    expect(outline.elementType).toBe('mixed');
  });

  it('reports unknown elementType for an empty array', () => {
    const outline = outlineJson([]);
    expect(outline.kind).toBe('array');
    if (outline.kind !== 'array') throw new Error('unreachable');
    expect(outline.length).toBe(0);
    expect(outline.elementType).toBe('unknown');
  });

  it('only samples the first sampleSize elements, not the whole array', () => {
    const arr = Array.from({ length: 100 }, (_, i) => ({ id: i, ...(i === 99 ? { extra: 'only-on-last' } : {}) }));
    const outline = outlineJson(arr, { sampleSize: 3 });
    expect(outline.kind).toBe('array');
    if (outline.kind !== 'array') throw new Error('unreachable');
    expect(outline.length).toBe(100);
    expect(outline.sampleKeys?.some((f) => f.name === 'extra')).toBe(false);
  });

  it('summarizes a top-level object as top-level keys with type and size', () => {
    const outline = outlineJson({ name: 'app', version: '1.0.0', deps: { a: 1, b: 2 }, items: [1, 2, 3] });
    expect(outline.kind).toBe('object');
    if (outline.kind !== 'object') throw new Error('unreachable');
    expect(outline.fields).toEqual(
      expect.arrayContaining([
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'deps', type: 'object', size: 2 },
        { name: 'items', type: 'array', size: 3 },
      ]),
    );
  });

  it('reports a top-level scalar as a primitive', () => {
    expect(outlineJson(42)).toEqual({ kind: 'primitive', type: 'number' });
    expect(outlineJson(null)).toEqual({ kind: 'primitive', type: 'null' });
  });
});

// Fixture provenance: FORMAT-DERIVED. AKIAIOSFODNN7EXAMPLE is the access key id AWS publishes as its documentation example (AWS IAM documentation, "Identifiers for IAM entities"); the surrounding key names are written for this test.
describe('outlineJson key redaction', () => {
  it('redacts a key that is itself a secret and keeps ordinary key names', () => {
    const outline = outlineJson({ AKIAIOSFODNN7EXAMPLE: 'x', api_key: 'y', name: 'z' });
    const names = outline.kind === 'object' ? outline.fields.map((f) => f.name) : [];
    expect(names).toContain('api_key');
    expect(names).toContain('name');
    expect(JSON.stringify(outline)).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('redacts a secret-named key in an array sample', () => {
    const outline = outlineJson([{ AKIAIOSFODNN7EXAMPLE: 1, id: 2 }]);
    expect(JSON.stringify(outline)).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(JSON.stringify(outline)).toContain('"id"');
  });

  it('loads the redaction config once per outline, not once per key', () => {
    vi.mocked(loadConfig).mockClear();
    outlineJson({ a: 1, b: 2, c: 3, d: 4 });
    expect(vi.mocked(loadConfig)).toHaveBeenCalledTimes(1);
  });
});

describe('formatJsonOutline', () => {
  it('renders array outline as a length/type header plus indented key lines', () => {
    const text = formatJsonOutline(outlineJson(PEOPLE.items));
    expect(text).toContain('array of 3 elements (object)');
    expect(text).toContain('id: number');
    expect(text).toContain('tags: array (2)');
  });

  it('renders object outline as one line per field', () => {
    const text = formatJsonOutline(outlineJson({ a: 1, b: [1, 2] }));
    expect(text).toContain('a: number');
    expect(text).toContain('b: array (2)');
  });

  it('renders empty object distinctly', () => {
    expect(formatJsonOutline(outlineJson({}))).toBe('(empty object)');
  });

  it('renders a scalar as (scalar TYPE)', () => {
    expect(formatJsonOutline(outlineJson('x'))).toBe('(scalar string)');
  });

  // HAND-DERIVED: a registry keyed by numeric ids, the shape of the flat sample registries an agent lists to find the two entries it is comparing.
  it('narrows an object to the keys containing the filter text, case-insensitively, and says how many of how many matched', () => {
    const registry = { '118615': { brand: 'a' }, '118623': { brand: 'b' }, '118700': { brand: 'c' }, Meta: 'x' };
    expect(formatJsonOutline(outlineJson(registry, { keyFilter: '1186' }))).toBe('118615: object (1)\n118623: object (1)\n(2 of 4 keys contain "1186")');
    expect(formatJsonOutline(outlineJson(registry, { keyFilter: 'META' }))).toBe('Meta: string\n(1 of 4 keys contain "META")');
  });

  it('reports a filter that matched nothing as a count rather than an empty object', () => {
    expect(formatJsonOutline(outlineJson({ a: 1, b: 2 }, { keyFilter: 'zz' }))).toBe('(0 of 2 keys contain "zz")');
  });
});

describe('parseJsonPath', () => {
  it('parses a plain dotted key path', () => {
    expect(parseJsonPath('data.items.name')).toEqual([
      { kind: 'key', name: 'data' },
      { kind: 'key', name: 'items' },
      { kind: 'key', name: 'name' },
    ]);
  });

  it('parses an array index segment', () => {
    expect(parseJsonPath('items[3]')).toEqual([
      { kind: 'key', name: 'items' },
      { kind: 'index', index: 3 },
    ]);
  });

  it('parses a negative array index segment', () => {
    expect(parseJsonPath('items[-1]')).toEqual([
      { kind: 'key', name: 'items' },
      { kind: 'index', index: -1 },
    ]);
  });

  it('parses a wildcard segment', () => {
    expect(parseJsonPath('items[*].id')).toEqual([
      { kind: 'key', name: 'items' },
      { kind: 'wildcard' },
      { kind: 'key', name: 'id' },
    ]);
  });

  it('parses a field=value filter segment', () => {
    expect(parseJsonPath('items[status=active]')).toEqual([
      { kind: 'key', name: 'items' },
      { kind: 'filter', field: 'status', value: 'active' },
    ]);
  });

  it('parses an empty spec as no ops', () => {
    expect(parseJsonPath('')).toEqual([]);
  });

  it('reads a quoted bracket segment as one literal key, dots and spaces included', () => {
    expect(parseJsonPath('["a.b"].c')).toEqual([{ kind: 'key', name: 'a.b' }, { kind: 'key', name: 'c' }]);
    expect(parseJsonPath("root['with space']")).toEqual([{ kind: 'key', name: 'root' }, { kind: 'key', name: 'with space' }]);
    expect(parseJsonPath('["say \\"hi\\""]')).toEqual([{ kind: 'key', name: 'say "hi"' }]);
  });

  it('keeps an equality filter whose value alone is quoted a filter', () => {
    expect(parseJsonPath('items[name="a.b"]')).toEqual([{ kind: 'key', name: 'items' }, { kind: 'filter', field: 'name', value: 'a.b' }]);
  });

  it('throws on an unterminated bracket', () => {
    expect(() => parseJsonPath('items[3')).toThrow(/unterminated/);
  });

  it('throws on an unrecognized bracket expression', () => {
    expect(() => parseJsonPath('items[!!]')).toThrow(/invalid bracket expression/);
  });
});

describe('evalJsonPath / queryJson', () => {
  it('addresses a key holding a dot, which a bare path splits into two keys', () => {
    const doc = { 'a.b': { c: 1 }, a: { b: { c: 2 } } };
    expect(queryJson(doc, '["a.b"].c').items).toEqual([1]);
    expect(queryJson(doc, 'a.b.c').items).toEqual([2]);
  });

  it('extracts a single scalar at a non-fanned path', () => {
    const result = queryJson(PEOPLE, 'items[0].name');
    expect(result.fanned).toBe(false);
    expect(result.items).toEqual(['Alice']);
  });

  it('extracts a nested object at a non-fanned path', () => {
    const result = queryJson(PEOPLE, 'items[1]');
    expect(result.fanned).toBe(false);
    expect(result.items).toEqual([{ id: 2, name: 'Bob', status: 'inactive', tags: [] }]);
  });

  it('returns the whole document for an empty path', () => {
    const result = queryJson(PEOPLE, '');
    expect(result.fanned).toBe(false);
    expect(result.items).toEqual([PEOPLE]);
  });

  it('projects a field across every array element with [*]', () => {
    const result = queryJson(PEOPLE, 'items[*].name');
    expect(result.fanned).toBe(true);
    expect(result.items).toEqual(['Alice', 'Bob', 'Carol']);
  });

  it('projects object values with [*] on an object', () => {
    const result = queryJson({ a: 1, b: 2, c: 3 }, '[*]');
    expect(result.fanned).toBe(true);
    expect(result.items.sort()).toEqual([1, 2, 3]);
  });

  it('filters array elements by field value with [field=value]', () => {
    const result = queryJson(PEOPLE, 'items[status=active]');
    expect(result.fanned).toBe(true);
    expect((result.items as Array<{ name: string }>).map((i) => i.name)).toEqual(['Alice', 'Carol']);
  });

  it('chains a filter with a further field projection', () => {
    const result = queryJson(PEOPLE, 'items[status=active].name');
    expect(result.fanned).toBe(true);
    expect(result.items).toEqual(['Alice', 'Carol']);
  });

  it('returns an empty fanned result when a filter matches nothing, rather than erroring', () => {
    const result = queryJson(PEOPLE, 'items[status=archived]');
    expect(result.fanned).toBe(true);
    expect(result.items).toEqual([]);
  });

  it('drops a per-item missing key after fanning out instead of erroring on heterogeneous shapes', () => {
    const mixed = { items: [{ a: 1 }, { b: 2 }] };
    const result = queryJson(mixed, 'items[*].a');
    expect(result.fanned).toBe(true);
    expect(result.items).toEqual([1]);
  });

  it('resolves a negative index from the end of the array', () => {
    const result = queryJson(PEOPLE, 'items[-1].name');
    expect(result.items).toEqual(['Carol']);
  });

  it('throws on a missing key at a non-fanned path', () => {
    expect(() => queryJson(PEOPLE, 'items[0].doesNotExist')).toThrow(/path not found/);
  });

  it('throws on a missing key that collides with an inherited Object.prototype member', () => {
    // 'toString', 'constructor', 'hasOwnProperty', etc. are visible via the `in` operator on any plain object even when absent as an own property -- a key lookup must only ever succeed for a real own property, never fall through to the prototype chain.
    const data = { id: 1 };
    expect(() => queryJson(data, 'toString')).toThrow(/path not found/);
    expect(() => queryJson(data, 'constructor')).toThrow(/path not found/);
    expect(() => queryJson(data, 'hasOwnProperty')).toThrow(/path not found/);
  });

  it('throws on an out-of-range index at a non-fanned path', () => {
    expect(() => queryJson(PEOPLE, 'items[99]')).toThrow(/out of range/);
  });

  it('throws on indexing into a non-array at a non-fanned path', () => {
    expect(() => queryJson(PEOPLE, 'items[0].name[0]')).toThrow(/non-array/);
  });

  it('throws on a key lookup against a non-object at a non-fanned path', () => {
    expect(() => queryJson(PEOPLE, 'items[0].name.nested')).toThrow(/path not found/);
  });

  it('evalJsonPath accepts pre-parsed ops directly', () => {
    const ops = parseJsonPath('items[0].id');
    const result = evalJsonPath(PEOPLE, ops);
    expect(result.items).toEqual([1]);
  });
});

// A wildcard step appended its matches with `next.push(...item)`, which is a call with one argument per item, so it failed with "Maximum call stack size exceeded" above roughly 125,000 elements -- a limit on the engine's call stack, not on memory. A 5 MB JSON array reached it, and `json-query` exists precisely so a file that size never has to be read whole. `yaml-query` runs the same evaluator, so it crashed on the same shape.
describe('a wildcard over an array too large to spread as call arguments', () => {
  const HUGE = 200_000

  it('fans out over every element instead of overflowing the call stack', () => {
    const doc = { items: Array.from({ length: HUGE }, (_, i) => i) }

    const out = evalJsonPath(doc, parseJsonPath('items[*]'))

    expect(out.items).toHaveLength(HUGE)
    expect(out.items[0]).toBe(0)
    expect(out.items[HUGE - 1]).toBe(HUGE - 1)
  })

  it('fans out over every value of a large object the same way', () => {
    const big: Record<string, number> = {}
    for (let i = 0; i < HUGE; i++) big[`k${i}`] = i

    const out = evalJsonPath({ items: big }, parseJsonPath('items[*]'))

    expect(out.items).toHaveLength(HUGE)
  })
})

describe('recursive descent and quoted filter expressions in json_query', () => {
  it('extracts deep keys recursively with ..key', () => {
    const postman = {
      info: { name: 'API Collection' },
      item: [
        {
          name: 'Group 1',
          item: [
            {
              name: 'Get User',
              request: { url: { raw: 'https://api.example.com/user/1' } },
            },
          ],
        },
        {
          name: 'Group 2',
          item: [
            {
              name: 'Delete User',
              request: { url: { raw: 'https://api.example.com/user/1' } },
            },
          ],
        },
      ],
    }

    const res = queryJson(postman, '..raw')
    expect(res.fanned).toBe(true)
    expect(res.items).toEqual([
      'https://api.example.com/user/1',
      'https://api.example.com/user/1',
    ])
  })

  it('chains recursive descent with subpath ..request.url.raw', () => {
    const postman = {
      item: [
        {
          request: { url: { raw: 'https://example.com/a' } },
        },
        {
          subitem: {
            request: { url: { raw: 'https://example.com/b' } },
          },
        },
      ],
    }

    const res = queryJson(postman, '..request.url.raw')
    expect(res.items).toEqual(['https://example.com/a', 'https://example.com/b'])
  })

  it('filters with double and single quoted strings', () => {
    const data = {
      items: [
        { id: 1, name: 'Alice Smith', tag: 'lead' },
        { id: 2, name: 'Bob Jones', tag: 'lead' },
        { id: 3, name: 'Carol White', tag: 'member' },
      ],
    }

    const res1 = queryJson(data, 'items[tag="lead"].name')
    expect(res1.items).toEqual(['Alice Smith', 'Bob Jones'])

    const res2 = queryJson(data, "items[name='Bob Jones'].id")
    expect(res2.items).toEqual([2])
  })

  it('handles escaped quotes and brackets in filter expressions', () => {
    const data = {
      items: [
        { id: 1, label: 'item [A]' },
        { id: 2, label: 'item "B"' },
      ],
    }

    const res1 = queryJson(data, 'items[label="item [A]"].id')
    expect(res1.items).toEqual([1])

    const res2 = queryJson(data, 'items[label="item \\"B\\""].id')
    expect(res2.items).toEqual([2])
  })

  it('prevents infinite recursion on circular structures', () => {
    const circular: Record<string, unknown> = { key: 'root' }
    circular.self = circular

    const res = queryJson(circular, '..key')
    expect(res.items).toEqual(['root'])
  })

  it('supports nested dot-path fields in filter expressions', () => {
    const data = {
      chunks: [
        { id: 'c1', metadata: { level: 1, type: 'section' } },
        { id: 'c2', metadata: { level: 2, type: 'subsection' } },
        { id: 'c3', metadata: { level: 1, type: 'section' } },
      ],
    }

    const res1 = queryJson(data, 'chunks[metadata.level=1].id')
    expect(res1.items).toEqual(['c1', 'c3'])

    const res2 = queryJson(data, 'chunks[metadata.type="subsection"].id')
    expect(res2.items).toEqual(['c2'])
  })

  it('supports JSONPath filter syntax with ?(@.field==val) and @.field=val', () => {
    const data = {
      chunks: [
        { id: 'c1', metadata: { level: 1, type: 'section' } },
        { id: 'c2', metadata: { level: 2, type: 'subsection' } },
      ],
    }

    const res1 = queryJson(data, 'chunks[?(@.metadata.level==1)].id')
    expect(res1.items).toEqual(['c1'])

    const res2 = queryJson(data, "chunks[@.metadata.type=='subsection'].id")
    expect(res2.items).toEqual(['c2'])
  })

  describe('JMESPath / jq projections', () => {
    const ORG = {
      name: 'Acme Corp',
      tier: 'enterprise',
      members: [
        { id: 1, name: 'Alice', role: 'admin', tags: ['core', 'lead'], address: { city: 'New York', zip: '10001' } },
        { id: 2, name: 'Bob', role: 'developer', tags: ['dev'], address: { city: 'London' } },
        { id: 3, name: 'Carol', role: 'developer', tags: ['qa'], address: { city: 'Paris', zip: '75000' } },
      ],
    }

    it('projects multiple fields into list tuples with [*].[field1, field2]', () => {
      const res = queryJson(ORG, 'members[*].[id, name]')
      expect(res.fanned).toBe(true)
      expect(res.items).toEqual([
        [1, 'Alice'],
        [2, 'Bob'],
        [3, 'Carol'],
      ])
    })

    it('supports jq-style empty bracket wildcard [].[field1, field2]', () => {
      const res = queryJson(ORG, 'members[].[id, role]')
      expect(res.fanned).toBe(true)
      expect(res.items).toEqual([
        [1, 'admin'],
        [2, 'developer'],
        [3, 'developer'],
      ])
    })

    it('projects nested paths and array indices in list projection', () => {
      const res = queryJson(ORG, 'members[*].[id, address.city, tags[0]]')
      expect(res.items).toEqual([
        [1, 'New York', 'core'],
        [2, 'London', 'dev'],
        [3, 'Paris', 'qa'],
      ])
    })

    it('defaults missing nested fields to null in list projection', () => {
      const res = queryJson(ORG, 'members[*].[id, address.zip]')
      expect(res.items).toEqual([
        [1, '10001'],
        [2, null],
        [3, '75000'],
      ])
    })

    it('auto-fans array target when wildcard is omitted with members.[field1, field2]', () => {
      const res = queryJson(ORG, 'members.[id, name]')
      expect(res.fanned).toBe(true)
      expect(res.items).toEqual([
        [1, 'Alice'],
        [2, 'Bob'],
        [3, 'Carol'],
      ])
    })

    it('projects a single object root without fanning', () => {
      const res = queryJson(ORG, '[name, tier]')
      expect(res.fanned).toBe(false)
      expect(res.items).toEqual([['Acme Corp', 'enterprise']])
    })

    it('chains equality filter before list projection', () => {
      const res = queryJson(ORG, 'members[role=developer].[id, name]')
      expect(res.fanned).toBe(true)
      expect(res.items).toEqual([
        [2, 'Bob'],
        [3, 'Carol'],
      ])
    })

    it('supports pipe syntax for list projection members[*] | [id, name]', () => {
      const res = queryJson(ORG, 'members[*] | [id, name]')
      expect(res.fanned).toBe(true)
      expect(res.items).toEqual([
        [1, 'Alice'],
        [2, 'Bob'],
        [3, 'Carol'],
      ])
    })

    it('projects multiple fields into objects with [*].{field1, field2}', () => {
      const res = queryJson(ORG, 'members[*].{id, name}')
      expect(res.fanned).toBe(true)
      expect(res.items).toEqual([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
        { id: 3, name: 'Carol' },
      ])
    })

    it('supports aliased keys and nested paths in object projection', () => {
      const res = queryJson(ORG, 'members[*].{memberId: id, city: address.city}')
      expect(res.items).toEqual([
        { memberId: 1, city: 'New York' },
        { memberId: 2, city: 'London' },
        { memberId: 3, city: 'Paris' },
      ])
    })

    it('uses leaf property name when unaliased nested path is given in object projection', () => {
      const res = queryJson(ORG, 'members[*].{id, address.city}')
      expect(res.items).toEqual([
        { id: 1, city: 'New York' },
        { id: 2, city: 'London' },
        { id: 3, city: 'Paris' },
      ])
    })

    it('supports quoted custom target keys in object projection', () => {
      const res = queryJson(ORG, 'members[*].{"custom.id": id, name}')
      expect(res.items).toEqual([
        { 'custom.id': 1, name: 'Alice' },
        { 'custom.id': 2, name: 'Bob' },
        { 'custom.id': 3, name: 'Carol' },
      ])
    })

    it('projects single object root into object without fanning', () => {
      const res = queryJson(ORG, '{orgName: name, tier}')
      expect(res.fanned).toBe(false)
      expect(res.items).toEqual([{ orgName: 'Acme Corp', tier: 'enterprise' }])
    })

    it('supports pipe syntax for object projection members[] | {id, name}', () => {
      const res = queryJson(ORG, 'members[] | {id, name}')
      expect(res.fanned).toBe(true)
      expect(res.items).toEqual([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
        { id: 3, name: 'Carol' },
      ])
    })

    it('defaults missing fields to null in object projection', () => {
      const res = queryJson(ORG, 'members[*].{id, zip: address.zip}')
      expect(res.items).toEqual([
        { id: 1, zip: '10001' },
        { id: 2, zip: null },
        { id: 3, zip: '75000' },
      ])
    })

    it('throws on unterminated {', () => {
      expect(() => parseJsonPath('members[*].{id, name')).toThrow(/unterminated '{'/)
    })

    it('throws on empty object projection {}', () => {
      expect(() => parseJsonPath('members[*].{}')).toThrow(/must specify at least one field/)
    })

    it('throws when attempting projection on primitive value when not fanned', () => {
      expect(() => queryJson(12345, '{id, name}')).toThrow(/cannot project fields on number value/)
      expect(() => queryJson(12345, '[id, name]')).toThrow(/cannot project fields on number value/)
    })
  })
})
