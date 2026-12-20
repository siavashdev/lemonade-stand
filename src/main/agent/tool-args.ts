/**
 * Prepares MCP tool calls. Local models send sloppy arguments (`"100"` for an
 * integer, `null` for an optional field, a JSON string where an array belongs),
 * so they are coerced against the tool's JSON Schema before the call, and calls
 * that can never succeed are refused with a readable reason. Slightly wrong tool
 * names are resolved here as well.
 */

type Schema = Record<string, unknown>

export interface PreparedArguments {
  /** Coerced deep copy of the input. The input object is never mutated. */
  args: Record<string, unknown>
  /** Corrections applied, one short string each, e.g. 'max_length: "100" -> 100'. */
  changes: string[]
  /** Reasons the call cannot succeed; empty means send it. */
  problems: string[]
}

export interface ToolNameResolution {
  /** The exact tool name to call, or null when nothing matches. */
  name: string | null
  /** True when `name` differs from what was requested. */
  renamed: boolean
  /** Close matches to offer when name is null (at most 5). */
  suggestions: string[]
}

const SEP = '__'
const MAX_DEPTH = 8
const MAX_TEXT = 40
const MAX_SUGGESTIONS = 5
const MAX_LISTED = 40
const NUMERIC = /^\s*-?\d+(\.\d+)?([eE][+-]?\d+)?\s*$/
const SIMPLE_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'])
// Keywords that restrict a value beyond its type. The server validates those.
const NARROWING = ['anyOf', 'oneOf', 'allOf', 'enum', 'const', 'not']

const isRecord = (value: unknown): value is Schema =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const own = (obj: Schema, key: string): unknown => (Object.hasOwn(obj, key) ? obj[key] : undefined)

function short(value: unknown): string {
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return `${short(value)} (a string)`
  if (typeof value === 'number' || typeof value === 'boolean') {
    return `${String(value)} (a ${typeof value})`
  }
  if (Array.isArray(value)) return 'an array'
  if (isRecord(value)) return 'an object'
  return `a ${typeof value}`
}

function isType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number'
    case 'integer':
      return Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isRecord(value)
    case 'null':
      return value === null
    default:
      return true
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Schema resolution

/** A schema node with `$ref` and `allOf` folded in. */
interface Resolved {
  /** Declared JSON types; null when the schema does not constrain the type. */
  types: string[] | null
  properties: Schema
  required: string[]
  /** A single schema, or one schema per position (tuple). */
  items: unknown
  /** The `additionalProperties` schema, when it is one. */
  additional: unknown
  /** anyOf / oneOf alternatives. */
  branches: unknown[] | null
  /** The values an enum or const allows. */
  literals: unknown[] | null
  nullable: boolean
  /** Constrained beyond a plain type, or not fully resolvable. */
  narrowed: boolean
  /** $ref / allOf expansions on the way here; bounds cyclic schemas. */
  depth: number
}

/** Local JSON pointer ('#/$defs/X', '#/definitions/X', ...) looked up in the root. */
function lookupRef(ref: string, root: Schema): unknown {
  if (ref === '#') return root
  if (!ref.startsWith('#/')) return undefined
  let current: unknown = root
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) {
      return undefined
    }
    current = (current as Schema)[key]
  }
  return current
}

function merge(into: Resolved, part: Resolved): void {
  into.types ??= part.types
  for (const [name, schema] of Object.entries(part.properties)) {
    const prior = own(into.properties, name)
    into.properties[name] = prior === undefined ? schema : { allOf: [prior, schema] }
  }
  for (const name of part.required) if (!into.required.includes(name)) into.required.push(name)
  into.items ??= part.items
  into.additional ??= part.additional
  into.branches ??= part.branches
  into.literals ??= part.literals
  into.nullable = into.nullable && part.nullable
  into.narrowed = into.narrowed || part.narrowed
  into.depth = Math.max(into.depth, part.depth)
}

function resolveSchema(schema: unknown, root: Schema, depth: number): Resolved {
  const out: Resolved = {
    types: null,
    properties: {},
    required: [],
    items: undefined,
    additional: undefined,
    branches: null,
    literals: null,
    nullable: true,
    narrowed: false,
    depth
  }
  if (!isRecord(schema)) return out

  const { type } = schema
  if (typeof type === 'string') {
    out.types = [type]
  } else if (Array.isArray(type) && type.length > 0 && type.every((t) => typeof t === 'string')) {
    out.types = type
  }
  if (isRecord(schema.properties)) out.properties = { ...schema.properties }
  if (Array.isArray(schema.required)) {
    out.required = [...new Set(schema.required.filter((name) => typeof name === 'string'))]
  }
  out.items = schema.items
  if (isRecord(schema.additionalProperties)) out.additional = schema.additionalProperties
  const alternatives = Array.isArray(schema.anyOf) ? schema.anyOf : schema.oneOf
  if (Array.isArray(alternatives)) out.branches = alternatives
  if (Array.isArray(schema.enum)) out.literals = schema.enum
  else if ('const' in schema) out.literals = [schema.const]
  out.narrowed = NARROWING.some((keyword) => keyword in schema)

  // Null is only refused when the schema says so; an unconstrained one accepts it.
  if (out.types) out.nullable = out.types.includes('null')
  else if (out.literals) out.nullable = out.literals.includes(null)
  else if (out.branches) {
    out.nullable =
      depth >= MAX_DEPTH || out.branches.some((b) => resolveSchema(b, root, depth + 1).nullable)
  }
  if (schema.nullable === true) out.nullable = true

  const parts: unknown[] = Array.isArray(schema.allOf) ? [...schema.allOf] : []
  if (typeof schema.$ref === 'string') {
    const target = lookupRef(schema.$ref, root)
    if (target === undefined) out.narrowed = true
    else parts.unshift(target)
  }
  if (parts.length > 0 && depth >= MAX_DEPTH) {
    out.narrowed = true
  } else {
    for (const part of parts) merge(out, resolveSchema(part, root, depth + 1))
  }
  return out
}

/** True when the value is one of the types the node declares, or one of its literals. */
function accepts(value: unknown, node: Resolved, root: Schema): boolean {
  if (node.types) return node.types.some((type) => isType(value, type))
  if (node.branches) {
    return node.branches.some((b) => accepts(value, resolveSchema(b, root, node.depth + 1), root))
  }
  return node.literals?.includes(value) ?? false
}

// ---------------------------------------------------------------------------
// Coercion

interface Ctx {
  root: Schema
  changes: string[]
}

function walk(value: unknown, schema: unknown, path: string, ctx: Ctx, depth: number): unknown {
  const node = resolveSchema(schema, ctx.root, depth)
  let current = value
  if (node.types) {
    if (!node.types.some((type) => isType(current, type))) {
      current = convert(current, node, path, ctx)
    }
  } else if (node.branches) {
    current = walkBranches(current, node, path, ctx)
  }
  if (Array.isArray(current)) walkItems(current, node, path, ctx)
  else if (isRecord(current)) walkProperties(current, node, path, ctx)
  return current
}

function walkProperties(obj: Schema, node: Resolved, path: string, ctx: Ctx): void {
  for (const key of Object.keys(obj)) {
    const sub = Object.hasOwn(node.properties, key) ? node.properties[key] : node.additional
    const value = obj[key]
    if (sub === undefined || value === undefined) continue
    const at = path ? `${path}.${key}` : key
    if (value !== null) {
      obj[key] = walk(value, sub, at, ctx, node.depth)
    } else if (!node.required.includes(key) && !resolveSchema(sub, ctx.root, node.depth).nullable) {
      delete obj[key]
      ctx.changes.push(`${at}: null removed`)
    }
  }
}

function walkItems(arr: unknown[], node: Resolved, path: string, ctx: Ctx): void {
  for (let i = 0; i < arr.length; i++) {
    const sub = Array.isArray(node.items) ? node.items[i] : node.items
    if (sub !== undefined) arr[i] = walk(arr[i], sub, `${path}[${i}]`, ctx, node.depth)
  }
}

/** Keep a value that already fits a branch; otherwise take the first branch that can coerce it. */
function walkBranches(value: unknown, node: Resolved, path: string, ctx: Ctx): unknown {
  const branches = node.branches ?? []
  const depth = node.depth + 1
  const fits = (candidate: unknown, branch: unknown): boolean =>
    accepts(candidate, resolveSchema(branch, ctx.root, depth), ctx.root)

  const kept = branches.findIndex((branch) => fits(value, branch))
  if (kept >= 0) return walk(value, branches[kept], path, ctx, depth)
  for (const branch of branches) {
    const scratch: Ctx = { root: ctx.root, changes: [] }
    const attempt = walk(structuredClone(value), branch, path, scratch, depth)
    if (fits(attempt, branch)) {
      ctx.changes.push(...scratch.changes)
      return attempt
    }
  }
  return value
}

function convert(value: unknown, node: Resolved, path: string, ctx: Ctx): unknown {
  for (const type of node.types ?? []) {
    const next = convertTo(value, type, node, ctx)
    if (next !== undefined) {
      ctx.changes.push(`${path}: ${short(value)} -> ${short(next)}`)
      return next
    }
  }
  return value
}

/** The value as `type`, or undefined when it cannot be converted. */
function convertTo(value: unknown, type: string, node: Resolved, ctx: Ctx): unknown {
  // The numbers 1 and 0 are what a model means by true and false. A number that
  // already fits another declared type never gets here (see walk).
  if (type === 'boolean' && (value === 0 || value === 1)) return value === 1
  if (typeof value === 'string') {
    if (type === 'integer' || type === 'number') {
      if (!NUMERIC.test(value)) return undefined
      const n = Number(value)
      return (type === 'integer' ? Number.isSafeInteger(n) : Number.isFinite(n)) ? n : undefined
    }
    if (type === 'boolean') {
      const text = value.trim().toLowerCase()
      return text === 'true' ? true : text === 'false' ? false : undefined
    }
    if (type === 'object') {
      const parsed = parseJson(value)
      return isRecord(parsed) ? parsed : undefined
    }
    if (type === 'array') {
      const parsed = parseJson(value)
      if (Array.isArray(parsed)) return parsed
    }
  }
  if (type === 'string') {
    return typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined
  }
  if (type === 'array' && value !== null && value !== undefined && !Array.isArray(value)) {
    return fitsItems(value, node, ctx) ? [value] : undefined
  }
  return undefined
}

/** Whether a lone value is acceptable as an element of the array `node` describes. */
function fitsItems(value: unknown, node: Resolved, ctx: Ctx): boolean {
  const schema = Array.isArray(node.items) ? node.items[0] : node.items
  const item = resolveSchema(schema, ctx.root, node.depth)
  if (!item.types && !item.branches && !item.literals) return true
  const scratch: Ctx = { root: ctx.root, changes: [] }
  return accepts(walk(structuredClone(value), schema, '', scratch, node.depth), item, ctx.root)
}

// ---------------------------------------------------------------------------
// Validation

const simpleTypes = (node: Resolved): string[] | null =>
  node.types && node.types.every((type) => SIMPLE_TYPES.has(type)) ? node.types : null

/** Top-level only, and conservative: anything the server validates better is skipped. */
function validate(args: Schema, root: Schema): string[] {
  const top = resolveSchema(root, root, 0)
  const problems: string[] = []
  const property = (name: string): Resolved | undefined =>
    Object.hasOwn(top.properties, name)
      ? resolveSchema(top.properties[name], root, top.depth)
      : undefined

  for (const name of top.required) {
    const value = own(args, name)
    const prop = property(name)
    if (value === undefined || (value === null && prop && !prop.nullable)) {
      const types = prop && simpleTypes(prop)
      const label = types ? ` (${types.join(' or ')})` : ''
      problems.push(`Missing required argument: ${name}${label}`)
    }
  }
  for (const name of Object.keys(top.properties)) {
    const value = own(args, name)
    const prop = property(name)
    if (value === undefined || value === null || !prop || prop.narrowed) continue
    const types = simpleTypes(prop)
    if (types && !types.some((type) => isType(value, type))) {
      const got = describeValue(value)
      problems.push(`Argument ${name} must be ${types.join(' or ')}, but got ${got}`)
    }
  }
  return problems
}

function isObjectSchema(schema: unknown): schema is Schema {
  if (!isRecord(schema)) return false
  const { type } = schema
  return (
    isRecord(schema.properties) ||
    type === 'object' ||
    (Array.isArray(type) && type.includes('object'))
  )
}

function copyOf(args: Schema): Schema {
  try {
    return structuredClone(args)
  } catch {
    return { ...args }
  }
}

/**
 * Coerce `args` to what the tool's `inputSchema` declares and report what can
 * never succeed. Never throws: on an internal error the arguments pass through.
 */
export function prepareToolArguments(
  schema: unknown,
  args: Record<string, unknown>
): PreparedArguments {
  const input: Schema = isRecord(args) ? args : {}
  try {
    const copy = structuredClone(input)
    if (!isObjectSchema(schema)) return { args: copy, changes: [], problems: [] }
    const ctx: Ctx = { root: schema, changes: [] }
    const walked = walk(copy, schema, '', ctx, 0)
    const result = isRecord(walked) ? walked : copy
    return { args: result, changes: ctx.changes, problems: validate(result, schema) }
  } catch {
    return { args: copyOf(input), changes: [], problems: [] }
  }
}

// ---------------------------------------------------------------------------
// Tool names

const nameKey = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '')

const toolPart = (name: string): string => {
  const at = name.indexOf(SEP)
  return at < 0 ? name : name.slice(at + SEP.length)
}

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = row
  }
  return prev[b.length]
}

/** Names containing the request (or contained in it) first, then the nearest by edit distance. */
function closest(wanted: string, names: string[]): string[] {
  const limit = Math.max(2, Math.floor(wanted.length * 0.3))
  return names
    .map((name, index) => {
      const key = nameKey(name)
      const related = key !== '' && (key.includes(wanted) || wanted.includes(key))
      return { name, index, related, gap: distance(key, wanted) }
    })
    .filter((c) => c.related || c.gap <= limit)
    .sort((a, b) => Number(b.related) - Number(a.related) || a.gap - b.gap || a.index - b.index)
    .slice(0, MAX_SUGGESTIONS)
    .map((c) => c.name)
}

/** Map a requested tool name onto the exact name of an available tool, when unambiguous. */
export function resolveToolName(
  requested: string,
  available: readonly string[]
): ToolNameResolution {
  if (available.length === 0 || available.includes(requested)) {
    return { name: requested, renamed: false, suggestions: [] }
  }
  const unresolved = (suggestions: string[]): ToolNameResolution => ({
    name: null,
    renamed: false,
    suggestions: suggestions.slice(0, MAX_SUGGESTIONS)
  })
  const wanted = nameKey(requested)
  if (wanted === '') return unresolved([])

  const names = [...new Set(available)]
  const same = names.filter((name) => nameKey(name) === wanted)
  if (same.length === 1) return { name: same[0], renamed: true, suggestions: [] }
  if (same.length > 1) return unresolved(same)

  // A tool name given without its server prefix.
  const bare = names.filter((name) => nameKey(toolPart(name)) === wanted)
  if (bare.length === 1) return { name: bare[0], renamed: true, suggestions: [] }
  if (bare.length > 1) return unresolved(bare)
  return unresolved(closest(wanted, names))
}

/** The message handed back to the model for a tool name that could not be resolved. */
export function describeUnknownTool(
  requested: string,
  resolution: ToolNameResolution,
  available: readonly string[]
): string {
  const head = `Unknown tool "${requested}".`
  if (resolution.suggestions.length > 0) {
    return `${head} Did you mean: ${resolution.suggestions.join(', ')}? Call it by its exact name.`
  }
  const more = available.length - MAX_LISTED
  const listed = available.slice(0, MAX_LISTED).join(', ')
  return `${head} Available tools: ${listed}${more > 0 ? ` (and ${more} more)` : ''}`
}
