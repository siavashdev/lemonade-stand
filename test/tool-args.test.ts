import { describe, expect, it } from 'vitest'
import {
  describeUnknownTool,
  prepareToolArguments,
  resolveToolName
} from '../src/main/agent/tool-args'

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required
})

// The real-world case: a `fetch` tool receiving max_length as a string.
const fetchSchema = object({ url: { type: 'string' }, max_length: { type: 'integer' } }, ['url'])

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

describe('prepareToolArguments: scalars', () => {
  it('turns a quoted integer into a number', () => {
    const r = prepareToolArguments(fetchSchema, { url: 'https://example.com', max_length: '100' })
    expect(r.args).toEqual({ url: 'https://example.com', max_length: 100 })
    expect(r.changes).toEqual(['max_length: "100" -> 100'])
    expect(r.problems).toEqual([])
  })

  it('accepts padding, decimals and exponents', () => {
    const schema = object({ i: { type: 'integer' }, f: { type: 'number' }, e: { type: 'integer' } })
    const r = prepareToolArguments(schema, { i: ' 42 ', f: '-0.5e1', e: '1e3' })
    expect(r.args).toEqual({ i: 42, f: -5, e: 1000 })
    expect(r.problems).toEqual([])
  })

  it('leaves a non-numeric string for an integer and says why', () => {
    const r = prepareToolArguments(fetchSchema, { url: 'u', max_length: 'abc' })
    expect(r.args).toEqual({ url: 'u', max_length: 'abc' })
    expect(r.changes).toEqual([])
    expect(r.problems).toEqual(['Argument max_length must be integer, but got "abc" (a string)'])
  })

  it('does not turn "3.5" or an unsafe number into an integer', () => {
    const a = prepareToolArguments(fetchSchema, { url: 'u', max_length: '3.5' })
    expect(a.args.max_length).toBe('3.5')
    expect(a.problems).toEqual(['Argument max_length must be integer, but got "3.5" (a string)'])

    const b = prepareToolArguments(fetchSchema, { url: 'u', max_length: '9007199254740993' })
    expect(b.args.max_length).toBe('9007199254740993')
    expect(b.problems).toHaveLength(1)
  })

  it('reports a fractional number given for an integer', () => {
    const r = prepareToolArguments(fetchSchema, { url: 'u', max_length: 3.5 })
    expect(r.args.max_length).toBe(3.5)
    expect(r.problems).toEqual(['Argument max_length must be integer, but got 3.5 (a number)'])
  })

  it('keeps an integer-valued number for an integer', () => {
    const r = prepareToolArguments(fetchSchema, { url: 'u', max_length: 3.0 })
    expect(r.problems).toEqual([])
  })

  it('reads the strings true and false in any case as booleans', () => {
    const schema = object({
      a: { type: 'boolean' },
      b: { type: 'boolean' },
      c: { type: 'boolean' }
    })
    const r = prepareToolArguments(schema, { a: 'true', b: 'FALSE', c: ' True ' })
    expect(r.args).toEqual({ a: true, b: false, c: true })
    expect(r.changes).toEqual(['a: "true" -> true', 'b: "FALSE" -> false', 'c: " True " -> true'])
  })

  it('reads the numbers 1 and 0 as booleans, and no other number', () => {
    const schema = object({ a: { type: 'boolean' }, b: { type: 'boolean' }, c: { type: 'boolean' } })
    const r = prepareToolArguments(schema, { a: 1, b: 0, c: 2 })
    expect(r.args).toEqual({ a: true, b: false, c: 2 })
    expect(r.changes).toEqual(['a: 1 -> true', 'b: 0 -> false'])
    expect(r.problems).toEqual(['Argument c must be boolean, but got 2 (a number)'])

    // A value that already fits one of the declared types is left alone.
    const either = object({ v: { type: ['integer', 'boolean'] } })
    expect(prepareToolArguments(either, { v: 1 }).args).toEqual({ v: 1 })
  })

  it('does not guess other booleans and never turns booleans into numbers', () => {
    const schema = object({ flag: { type: 'boolean' }, n: { type: 'integer' } })
    const r = prepareToolArguments(schema, { flag: 'yes', n: true })
    expect(r.args).toEqual({ flag: 'yes', n: true })
    expect(r.problems).toEqual([
      'Argument flag must be boolean, but got "yes" (a string)',
      'Argument n must be integer, but got true (a boolean)'
    ])
  })

  it('turns numbers and booleans into strings but leaves structures alone', () => {
    const schema = object({ name: { type: 'string' }, flag: { type: 'string' } })
    const r = prepareToolArguments(schema, { name: 42, flag: false })
    expect(r.args).toEqual({ name: '42', flag: 'false' })
    expect(r.changes).toEqual(['name: 42 -> "42"', 'flag: false -> "false"'])

    expect(prepareToolArguments(schema, { name: ['x'] }).problems).toEqual([
      'Argument name must be string, but got an array'
    ])
    expect(prepareToolArguments(schema, { name: { a: 1 } }).problems).toEqual([
      'Argument name must be string, but got an object'
    ])
  })

  it('tries each declared type in order and keeps a value that already fits one', () => {
    const schema = object({
      v: { type: ['integer', 'boolean'] },
      w: { type: ['integer', 'string'] }
    })
    const r = prepareToolArguments(schema, { v: 'true', w: '7' })
    expect(r.args).toEqual({ v: true, w: '7' })
  })

  it('truncates long values in change and problem text', () => {
    const long = 'x'.repeat(100)
    const r = prepareToolArguments(fetchSchema, { url: 'u', max_length: long })
    expect(r.problems[0]).toContain('…')
    expect(r.problems[0]).not.toContain('x'.repeat(40))

    const list = object({ tags: { type: 'array', items: { type: 'string' } } })
    const parsed = prepareToolArguments(list, { tags: JSON.stringify(Array(30).fill('abc')) })
    expect(parsed.args.tags).toHaveLength(30)
    expect(parsed.changes[0]).toContain('…')
    expect(parsed.changes[0].length).toBeLessThan(120)
  })
})

describe('prepareToolArguments: arrays and objects', () => {
  const schema = object({
    tags: { type: 'array', items: { type: 'string' } },
    opts: { type: 'object' }
  })

  it('parses JSON strings into arrays and objects', () => {
    const r = prepareToolArguments(schema, { tags: '["a","b"]', opts: '{"depth":2}' })
    expect(r.args).toEqual({ tags: ['a', 'b'], opts: { depth: 2 } })
    expect(r.changes).toEqual([
      'tags: "[\\"a\\",\\"b\\"]" -> ["a","b"]',
      'opts: "{\\"depth\\":2}" -> {"depth":2}'
    ])
    expect(r.problems).toEqual([])
  })

  it('does not take a JSON string of the wrong shape', () => {
    const r = prepareToolArguments(schema, { opts: '[1]' })
    expect(r.args.opts).toBe('[1]')
    expect(r.problems).toEqual(['Argument opts must be object, but got "[1]" (a string)'])
  })

  it('wraps a lone value into a one-element array', () => {
    const r = prepareToolArguments(schema, { tags: 'a' })
    expect(r.args.tags).toEqual(['a'])
    expect(r.changes).toEqual(['tags: "a" -> ["a"]'])
  })

  it('coerces the wrapped element and only wraps what fits the items', () => {
    const ids = object({ ids: { type: 'array', items: { type: 'integer' } } })
    const wrapped = prepareToolArguments(ids, { ids: '5' })
    expect(wrapped.args.ids).toEqual([5])
    expect(wrapped.changes).toEqual(['ids: "5" -> ["5"]', 'ids[0]: "5" -> 5'])

    const unfit = prepareToolArguments(ids, { ids: 'abc' })
    expect(unfit.args.ids).toBe('abc')
    expect(unfit.problems).toEqual(['Argument ids must be array, but got "abc" (a string)'])

    const records = object({ rows: { type: 'array', items: { type: 'object' } } })
    expect(prepareToolArguments(records, { rows: { a: 1 } }).args.rows).toEqual([{ a: 1 }])

    const unconstrained = object({ rows: { type: 'array' } })
    expect(prepareToolArguments(unconstrained, { rows: { a: 1 } }).args.rows).toEqual([{ a: 1 }])
  })

  it('never turns null into another type', () => {
    const r = prepareToolArguments(object({ ids: { type: 'array' } }, ['ids']), { ids: null })
    expect(r.args.ids).toBeNull()
    expect(r.problems).toEqual(['Missing required argument: ids (array)'])
  })

  it('coerces array items, including objects inside arrays', () => {
    const ids = object({ ids: { type: 'array', items: { type: 'integer' } } })
    const r = prepareToolArguments(ids, { ids: ['1', 2, '3'] })
    expect(r.args.ids).toEqual([1, 2, 3])
    expect(r.changes).toEqual(['ids[0]: "1" -> 1', 'ids[2]: "3" -> 3'])

    const rows = object({
      rows: { type: 'array', items: object({ n: { type: 'integer' }, tag: { type: 'string' } }) }
    })
    const nested = prepareToolArguments(rows, { rows: [{ n: '1', tag: null }, { n: '2' }] })
    expect(nested.args.rows).toEqual([{ n: 1 }, { n: 2 }])
    expect(nested.changes).toEqual([
      'rows[0].n: "1" -> 1',
      'rows[0].tag: null removed',
      'rows[1].n: "2" -> 2'
    ])
  })

  it('applies tuple items by position', () => {
    const tuple = object({
      point: { type: 'array', items: [{ type: 'number' }, { type: 'string' }] }
    })
    const r = prepareToolArguments(tuple, { point: ['1.5', 2, '3'] })
    expect(r.args.point).toEqual([1.5, '2', '3'])
  })
})

describe('prepareToolArguments: nested schemas', () => {
  it('coerces nested object properties with a dotted path', () => {
    const schema = object({
      options: object({ depth: { type: 'integer' }, deep: object({ on: { type: 'boolean' } }) })
    })
    const r = prepareToolArguments(schema, { options: { depth: '3', deep: { on: 'true' } } })
    expect(r.args).toEqual({ options: { depth: 3, deep: { on: true } } })
    expect(r.changes).toEqual(['options.depth: "3" -> 3', 'options.deep.on: "true" -> true'])
  })

  it('uses an additionalProperties schema for the other keys', () => {
    const schema = object({
      limits: {
        type: 'object',
        properties: { a: { type: 'string' } },
        additionalProperties: { type: 'integer' }
      }
    })
    const r = prepareToolArguments(schema, { limits: { a: 1, b: '2', c: 3 } })
    expect(r.args.limits).toEqual({ a: '1', b: 2, c: 3 })
  })

  it('parses a JSON string for a nested object before walking into it', () => {
    const schema = object({ options: object({ depth: { type: 'integer' } }) })
    const r = prepareToolArguments(schema, { options: '{"depth":"4"}' })
    expect(r.args.options).toEqual({ depth: 4 })
    expect(r.changes).toHaveLength(2)
  })

  it('resolves $defs and definitions references', () => {
    const modern = {
      type: 'object',
      properties: {
        limit: { $ref: '#/$defs/Limit' },
        list: { type: 'array', items: { $ref: '#/$defs/Limit' } }
      },
      $defs: { Limit: { type: 'integer' } }
    }
    const r = prepareToolArguments(modern, { limit: '5', list: ['1', '2'] })
    expect(r.args).toEqual({ limit: 5, list: [1, 2] })

    const legacy = {
      type: 'object',
      properties: { limit: { $ref: '#/definitions/Limit' } },
      definitions: { Limit: { type: 'integer' } }
    }
    expect(prepareToolArguments(legacy, { limit: '5' }).args).toEqual({ limit: 5 })
    expect(prepareToolArguments(legacy, { limit: 'abc' }).problems).toEqual([
      'Argument limit must be integer, but got "abc" (a string)'
    ])
  })

  it('coerces through a recursive reference', () => {
    const tree = {
      type: 'object',
      properties: { node: { $ref: '#/$defs/Node' } },
      $defs: {
        Node: {
          type: 'object',
          properties: {
            value: { type: 'integer' },
            children: { type: 'array', items: { $ref: '#/$defs/Node' } }
          }
        }
      }
    }
    const r = prepareToolArguments(tree, {
      node: { value: '1', children: [{ value: '2', children: [{ value: '3' }] }] }
    })
    expect(r.args).toEqual({
      node: { value: 1, children: [{ value: 2, children: [{ value: 3 }] }] }
    })
  })

  it('merges the properties and required names of allOf parts', () => {
    const schema = {
      type: 'object',
      allOf: [object({ a: { type: 'integer' } }, ['a']), object({ b: { type: 'boolean' } })]
    }
    expect(prepareToolArguments(schema, { a: '1', b: 'true' }).args).toEqual({ a: 1, b: true })
    expect(prepareToolArguments(schema, { b: true }).problems).toEqual([
      'Missing required argument: a (integer)'
    ])
  })

  it('treats a schema with properties but no type as an object', () => {
    const r = prepareToolArguments({ properties: { n: { type: 'integer' } } }, { n: '5' })
    expect(r.args).toEqual({ n: 5 })
  })
})

describe('prepareToolArguments: anyOf and oneOf', () => {
  it('keeps a value that already matches a branch, even if a later branch could coerce it', () => {
    const order = [
      [{ type: 'string' }, { type: 'integer' }],
      [{ type: 'integer' }, { type: 'string' }]
    ]
    for (const anyOf of order) {
      const schema = object({ v: { anyOf } })
      for (const v of ['5', 'abc', 5]) {
        const r = prepareToolArguments(schema, { v })
        expect(r.args).toEqual({ v })
        expect(r.changes).toEqual([])
      }
    }
  })

  it('coerces with the first branch that can', () => {
    const schema = object({ v: { anyOf: [{ type: 'string' }, { type: 'integer' }] } })
    expect(prepareToolArguments(schema, { v: true })).toMatchObject({
      args: { v: 'true' },
      changes: ['v: true -> "true"']
    })

    const numeric = object({ v: { oneOf: [{ type: 'integer' }, { type: 'boolean' }] } })
    expect(prepareToolArguments(numeric, { v: '7' }).args).toEqual({ v: 7 })
    expect(prepareToolArguments(numeric, { v: 'TRUE' }).args).toEqual({ v: true })
  })

  it('leaves a value no branch can take, without a problem (the server validates it)', () => {
    const schema = object({ v: { anyOf: [{ type: 'integer' }, { type: 'boolean' }] } })
    const r = prepareToolArguments(schema, { v: 'xyz' })
    expect(r.args).toEqual({ v: 'xyz' })
    expect(r.changes).toEqual([])
    expect(r.problems).toEqual([])
  })

  it('coerces inside the chosen branch (optional array, nullable integer)', () => {
    const schema = object({
      list: { anyOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'null' }] },
      n: { anyOf: [{ type: 'integer' }, { type: 'null' }] }
    })
    const r = prepareToolArguments(schema, { list: '["1","2"]', n: '5' })
    expect(r.args).toEqual({ list: [1, 2], n: 5 })
    expect(r.changes).toEqual([
      'list: "[\\"1\\",\\"2\\"]" -> ["1","2"]',
      'list[0]: "1" -> 1',
      'list[1]: "2" -> 2',
      'n: "5" -> 5'
    ])
    expect(prepareToolArguments(schema, { list: 3 }).args.list).toEqual([3])
  })

  it('walks into the matching object branch', () => {
    const schema = object({
      opts: { anyOf: [object({ depth: { type: 'integer' } }), { type: 'null' }] }
    })
    const r = prepareToolArguments(schema, { opts: { depth: '2' } })
    expect(r.args).toEqual({ opts: { depth: 2 } })
  })
})

describe('prepareToolArguments: null and required', () => {
  const schema = object(
    {
      path: { type: 'string' },
      depth: { type: 'integer' },
      tag: { type: ['string', 'null'] },
      choice: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      loose: {},
      flexible: { nullable: true, type: 'string' },
      options: object({ depth: { type: 'integer' } })
    },
    ['path']
  )

  it('removes null for an optional property that does not allow it', () => {
    const r = prepareToolArguments(schema, { path: 'p', depth: null, options: { depth: null } })
    expect(r.args).toEqual({ path: 'p', options: {} })
    expect(r.changes).toEqual(['depth: null removed', 'options.depth: null removed'])
    expect(r.problems).toEqual([])
  })

  it('keeps null where the schema allows it or says nothing', () => {
    const args = { path: 'p', tag: null, choice: null, loose: null, flexible: null }
    const r = prepareToolArguments(schema, args)
    expect(r.args).toEqual(args)
    expect(r.changes).toEqual([])
  })

  it('reports a required property that is null as missing', () => {
    const r = prepareToolArguments(schema, { path: null })
    expect(r.args.path).toBeNull()
    expect(r.problems).toEqual(['Missing required argument: path (string)'])
  })

  it('accepts null for a required property whose type allows it', () => {
    const nullable = object({ tag: { type: ['string', 'null'] } }, ['tag'])
    expect(prepareToolArguments(nullable, { tag: null }).problems).toEqual([])
  })

  it('reports missing required arguments with their type when it is simple', () => {
    expect(prepareToolArguments(fetchSchema, { max_length: 1 }).problems).toEqual([
      'Missing required argument: url (string)'
    ])

    const mixed = object(
      {
        q: { type: ['string', 'array'] },
        either: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        free: {}
      },
      ['q', 'either', 'free', 'unlisted']
    )
    expect(prepareToolArguments(mixed, {}).problems).toEqual([
      'Missing required argument: q (string or array)',
      'Missing required argument: either',
      'Missing required argument: free',
      'Missing required argument: unlisted'
    ])
  })

  it('lists missing arguments before type mismatches', () => {
    const r = prepareToolArguments(fetchSchema, { max_length: 'abc' })
    expect(r.problems).toEqual([
      'Missing required argument: url (string)',
      'Argument max_length must be integer, but got "abc" (a string)'
    ])
  })
})

describe('prepareToolArguments: validation is top-level and conservative', () => {
  it.each([
    ['anyOf', { anyOf: [{ type: 'integer' }, { type: 'boolean' }] }],
    ['oneOf', { oneOf: [{ type: 'integer' }, { type: 'boolean' }] }],
    ['allOf', { allOf: [{ type: 'integer' }] }],
    ['enum', { type: 'integer', enum: [1, 2] }],
    ['const', { type: 'integer', const: 1 }],
    ['not', { type: 'integer', not: { const: 3 } }],
    ['an unresolvable $ref', { $ref: '#/$defs/Missing' }],
    ['a remote $ref', { $ref: 'https://example.com/schema.json' }]
  ])('leaves %s to the server', (_name, property) => {
    const r = prepareToolArguments(object({ v: property }), { v: 'abc' })
    expect(r.args).toEqual({ v: 'abc' })
    expect(r.problems).toEqual([])
  })

  it('does not validate nested values', () => {
    const schema = object({ options: object({ depth: { type: 'integer' } }, ['depth']) })
    expect(prepareToolArguments(schema, { options: { depth: 'abc' } }).problems).toEqual([])
  })

  it.each([
    [{ type: 'number' }, [1], 'Argument v must be number, but got an array'],
    [
      { type: 'array', items: { type: 'integer' } },
      { a: 1 },
      'Argument v must be array, but got an object'
    ],
    [{ type: 'object' }, true, 'Argument v must be object, but got true (a boolean)'],
    [
      { type: ['integer', 'boolean'] },
      'x',
      'Argument v must be integer or boolean, but got "x" (a string)'
    ]
  ])('describes a mismatch for %j', (property, value, message) => {
    expect(prepareToolArguments(object({ v: property }), { v: value }).problems).toEqual([message])
  })

  it('ignores arguments the schema does not know', () => {
    const r = prepareToolArguments(fetchSchema, { url: 'u', extra: '1' })
    expect(r.args).toEqual({ url: 'u', extra: '1' })
    expect(r.problems).toEqual([])
  })
})

describe('prepareToolArguments: safety', () => {
  it('never mutates its input and returns an independent deep copy', () => {
    const input = deepFreeze({
      url: 'u',
      max_length: '100',
      tags: ['a'],
      options: { depth: '3', gone: null }
    })
    const snapshot = structuredClone(input)
    const schema = object({
      url: { type: 'string' },
      max_length: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string' } },
      options: object({ depth: { type: 'integer' }, gone: { type: 'string' } })
    })
    const r = prepareToolArguments(schema, input)
    expect(r.args).toEqual({ url: 'u', max_length: 100, tags: ['a'], options: { depth: 3 } })
    expect(input).toEqual(snapshot)
    expect(r.args).not.toBe(input)
    expect(r.args.tags).not.toBe(input.tags)
    expect(r.args.options).not.toBe(input.options)
  })

  it.each([
    ['an empty schema', {}],
    ['no schema', undefined],
    ['null', null],
    ['a string', 'object'],
    ['a non-object type', { type: 'string' }],
    ['an array schema', { type: 'array', items: { type: 'integer' } }]
  ])('passes the arguments through for %s', (_name, schema) => {
    const args = { a: '1', nested: { b: '2' } }
    const r = prepareToolArguments(schema, args)
    expect(r.args).toEqual(args)
    expect(r.args).not.toBe(args)
    expect(r.args.nested).not.toBe(args.nested)
    expect(r.changes).toEqual([])
    expect(r.problems).toEqual([])
  })

  it('survives cyclic references', () => {
    const cycle = (defs: Record<string, unknown>) => ({
      type: 'object',
      properties: {
        a: { $ref: '#/$defs/A' },
        list: { type: 'array', items: { $ref: '#/$defs/A' } }
      },
      $defs: defs
    })
    const schemas = [
      cycle({ A: { $ref: '#/$defs/A' } }),
      cycle({ A: { $ref: '#/$defs/B' }, B: { $ref: '#/$defs/A' } }),
      cycle({ A: { allOf: [{ $ref: '#/$defs/A' }] } }),
      cycle({ A: { anyOf: [{ $ref: '#/$defs/A' }, { type: 'string' }] } }),
      cycle({ A: { type: 'array', items: { $ref: '#/$defs/A' } } })
    ]
    for (const schema of schemas) {
      expect(() => prepareToolArguments(schema, { a: 5, list: [1] })).not.toThrow()
    }
    const r = prepareToolArguments(schemas[0], { a: '5', list: ['6'] })
    expect(r.args).toEqual({ a: '5', list: ['6'] })
    expect(r.problems).toEqual([])
  })

  it('survives a schema object that contains itself', () => {
    const loop: Record<string, unknown> = { type: 'object', properties: {} }
    loop.allOf = [loop]
    ;(loop.properties as Record<string, unknown>).self = loop
    const r = prepareToolArguments(loop, { self: { self: { n: '1' } } })
    expect(r.args).toEqual({ self: { self: { n: '1' } } })
  })

  it('returns the arguments untouched when the schema cannot be read', () => {
    const hostile = {
      type: 'object',
      get properties(): never {
        throw new Error('boom')
      }
    }
    const args = { n: '1' }
    const r = prepareToolArguments(hostile, args)
    expect(r).toEqual({ args: { n: '1' }, changes: [], problems: [] })
    expect(r.args).not.toBe(args)
  })

  it('treats arguments that are not an object as empty', () => {
    const r = prepareToolArguments(fetchSchema, null as unknown as Record<string, unknown>)
    expect(r.args).toEqual({})
    expect(r.problems).toEqual(['Missing required argument: url (string)'])
  })
})

describe('resolveToolName', () => {
  const tools = [
    'playwright__browser_navigate',
    'playwright__browser_click',
    'filesystem__read_text_file',
    'filesystem__write_file',
    'memory__create_entities'
  ]

  it('lets everything through when the catalogue is unknown', () => {
    expect(resolveToolName('anything_at_all', [])).toEqual({
      name: 'anything_at_all',
      renamed: false,
      suggestions: []
    })
  })

  it('keeps an exact name', () => {
    expect(resolveToolName('filesystem__write_file', tools)).toEqual({
      name: 'filesystem__write_file',
      renamed: false,
      suggestions: []
    })
  })

  it('fixes case and punctuation', () => {
    expect(resolveToolName('Playwright__Browser-Navigate', tools)).toEqual({
      name: 'playwright__browser_navigate',
      renamed: true,
      suggestions: []
    })
    const loose = resolveToolName(' filesystem.read text file ', tools)
    expect(loose.name).toBe('filesystem__read_text_file')
  })

  it('adds the server to a bare name that is unique', () => {
    expect(resolveToolName('browser_navigate', tools)).toEqual({
      name: 'playwright__browser_navigate',
      renamed: true,
      suggestions: []
    })
    expect(resolveToolName('Read-Text-File', tools).name).toBe('filesystem__read_text_file')
    // The tool part is whatever follows the first separator, even if it has one itself.
    expect(resolveToolName('a__b', ['x__a__b', 'y__c']).name).toBe('x__a__b')
  })

  it('refuses a bare name that several tools share', () => {
    const shared = ['alpha__search', 'beta__search', 'beta__other']
    expect(resolveToolName('search', shared)).toEqual({
      name: null,
      renamed: false,
      suggestions: ['alpha__search', 'beta__search']
    })
  })

  it('refuses a name that matches several tools once punctuation is ignored', () => {
    const res = resolveToolName('SRV__READ_FILE', ['srv__read_file', 'srv__readFile', 'srv__list'])
    expect(res.name).toBeNull()
    expect(res.suggestions).toEqual(['srv__read_file', 'srv__readFile'])
  })

  it('ignores duplicates in the catalogue', () => {
    expect(resolveToolName('A__X', ['a__x', 'a__x']).name).toBe('a__x')
  })

  it('suggests close names for a typo, best first', () => {
    const res = resolveToolName('playwright__browser_navgate', tools)
    expect(res.name).toBeNull()
    expect(res.renamed).toBe(false)
    expect(res.suggestions[0]).toBe('playwright__browser_navigate')
    expect(res.suggestions.length).toBeLessThanOrEqual(5)
    expect(res.suggestions).not.toContain('memory__create_entities')
  })

  it('suggests names that contain the request before merely similar ones', () => {
    const res = resolveToolName('readfile', ['reedfile', 'srv__read_file_all'])
    expect(res.suggestions).toEqual(['srv__read_file_all', 'reedfile'])
  })

  it('offers at most five suggestions', () => {
    const many = Array.from({ length: 8 }, (_, i) => `srv__tool_${i}`)
    const res = resolveToolName('srv__tool', many)
    expect(res.name).toBeNull()
    expect(res.suggestions).toEqual(many.slice(0, 5))
  })

  it('has no suggestions when nothing is close', () => {
    expect(resolveToolName('zzz_unrelated', tools)).toEqual({
      name: null,
      renamed: false,
      suggestions: []
    })
    expect(resolveToolName('---', tools)).toEqual({ name: null, renamed: false, suggestions: [] })
  })
})

describe('describeUnknownTool', () => {
  it('offers the suggestions', () => {
    const resolution = { name: null, renamed: false, suggestions: ['a__x', 'b__y'] }
    expect(describeUnknownTool('x', resolution, ['a__x', 'b__y', 'c__z'])).toBe(
      'Unknown tool "x". Did you mean: a__x, b__y? Call it by its exact name.'
    )
    expect(describeUnknownTool('x', { ...resolution, suggestions: ['a__x'] }, [])).toBe(
      'Unknown tool "x". Did you mean: a__x? Call it by its exact name.'
    )
  })

  it('lists the available tools when nothing is close', () => {
    const tools = ['a__one', 'a__two', 'b__three']
    expect(describeUnknownTool('zzz', resolveToolName('zzz', tools), tools)).toBe(
      'Unknown tool "zzz". Available tools: a__one, a__two, b__three'
    )
  })

  it('lists at most 40 tools and counts the rest', () => {
    const tools = Array.from({ length: 45 }, (_, i) => `srv__tool${String(i).padStart(2, '0')}`)
    const none = { name: null, renamed: false, suggestions: [] }
    const message = describeUnknownTool('zzz', none, tools)
    const head = 'Unknown tool "zzz". Available tools: srv__tool00, srv__tool01, '
    expect(message.startsWith(head)).toBe(true)
    expect(message).toContain('srv__tool39')
    expect(message).not.toContain('srv__tool40')
    expect(message.endsWith(' (and 5 more)')).toBe(true)

    const exact = describeUnknownTool('zzz', none, tools.slice(0, 40))
    expect(exact.endsWith('srv__tool39')).toBe(true)
  })
})
