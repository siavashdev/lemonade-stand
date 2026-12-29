// Spreadsheet references: shifting them when rows are added or formulas copied, and
// translating Excel table references into ordinary ones the engine can calculate.

export function columnNumber(name: string): number {
  return [...name.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
}

export function columnName(n: number): string {
  let name = ''
  for (; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  return name
}

export interface CellAddress {
  row: number
  col: number
}

export interface Range {
  from: CellAddress
  to: CellAddress
}

export function parseCell(ref: string): CellAddress | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref.trim())
  return m ? { col: columnNumber(m[1]), row: Number(m[2]) } : null
}

export function parseRange(ref: string): Range | null {
  const [a, b = a] = ref.split(':')
  const from = parseCell(a)
  const to = parseCell(b)
  return from && to ? { from, to } : null
}

export function cellRef(row: number, col: number): string {
  return `${columnName(col)}${row}`
}

export function rangeRef(range: Range): string {
  const a = cellRef(range.from.row, range.from.col)
  const b = cellRef(range.to.row, range.to.col)
  return a === b ? a : `${a}:${b}`
}

export function quoteSheet(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !/^[A-Za-z]{1,3}\d+$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`
}

/** One end of a reference; a row range has no column, a column range no row. */
interface End {
  col?: number
  row?: number
  colAbs: boolean
  rowAbs: boolean
}

export interface Reference {
  /** The sheet written in front of it, or null. */
  sheet: string | null
  from: End
  to?: End
}

function end(text: string): End {
  const m = /^(\$?)([A-Z]*)(\$?)(\d*)$/i.exec(text)!
  return {
    ...(m[2] ? { col: columnNumber(m[2]) } : {}),
    ...(m[4] ? { row: Number(m[4]) } : {}),
    colAbs: m[2] ? m[1] === '$' : false,
    rowAbs: m[2] ? m[3] === '$' : m[1] === '$' || m[3] === '$'
  }
}

function render(e: End): string {
  return (
    (e.col !== undefined ? `${e.colAbs ? '$' : ''}${columnName(e.col)}` : '') +
    (e.row !== undefined ? `${e.rowAbs ? '$' : ''}${e.row}` : '')
  )
}

// A cell (optionally ranged), a column range or a row range, not part of a name.
const REFERENCE = /^(?:\$?[A-Z]{1,3}\$?\d{1,7}(?::\$?[A-Z]{1,3}\$?\d{1,7})?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?\d{1,7}:\$?\d{1,7})(?![\p{L}\p{N}_(!.])/iu
// Sheet, table and defined names may use any letters.
const NAME = /^[\p{L}_\\][\p{L}\p{N}_.]*/u

/** Skip a "string", a [structured reference] or a name, returning its end. */
function skip(formula: string, at: number): number {
  const c = formula[at]
  if (c === '"') {
    let i = at + 1
    while (i < formula.length) {
      if (formula[i] === '"' && formula[i + 1] === '"') i += 2
      else if (formula[i] === '"') return i + 1
      else i++
    }
    return i
  }
  if (c === '[') {
    let depth = 0
    for (let i = at; i < formula.length; i++) {
      if (formula[i] === "'") i++
      else if (formula[i] === '[') depth++
      else if (formula[i] === ']' && --depth === 0) return i + 1
    }
    return formula.length
  }
  const name = NAME.exec(formula.slice(at))
  if (name) return at + name[0].length
  return at + 1
}

/** Rewrite every cell, row and column reference; strings and table references stay. */
export function mapReferences(formula: string, map: (ref: Reference) => Reference): string {
  let out = ''
  let sheet: string | null = null
  let i = 0
  while (i < formula.length) {
    const rest = formula.slice(i)
    const quoted = /^'((?:[^']|'')*)'!/.exec(rest)
    const bare = /^([\p{L}_][\p{L}\p{N}_.]*)!/u.exec(rest)
    if (quoted || bare) {
      const prefix = (quoted ?? bare)!
      sheet = quoted ? prefix[1].replace(/''/g, "'") : prefix[1]
      out += prefix[0]
      i += prefix[0].length
      continue
    }
    const previous = formula[i - 1] ?? ''
    const match: RegExpExecArray | null = /[\p{L}\p{N}_.]/u.test(previous) && previous !== '!' ? null : REFERENCE.exec(rest)
    if (match) {
      const [a, b] = match[0].split(':')
      const ref = map({ sheet, from: end(a), ...(b !== undefined ? { to: end(b) } : {}) })
      out += render(ref.from) + (ref.to ? `:${render(ref.to)}` : '')
      i += match[0].length
      sheet = null
      continue
    }
    const next = skip(formula, i)
    out += formula.slice(i, next)
    i = next
    sheet = null
  }
  return out
}

/** A formula copied `rows` down and `cols` right: relative references move. */
export function shiftFormula(formula: string, rows: number, cols = 0): string {
  const move = (e: End): End => ({
    ...e,
    ...(e.row !== undefined && !e.rowAbs ? { row: Math.max(1, e.row + rows) } : {}),
    ...(e.col !== undefined && !e.colAbs ? { col: Math.max(1, e.col + cols) } : {})
  })
  return mapReferences(formula, (ref) => ({ ...ref, from: move(ref.from), ...(ref.to ? { to: move(ref.to) } : {}) }))
}

/** Stretch ranges that ended on the old last row of a data block to its new one. */
export function extendRanges(
  formula: string,
  options: {
    sheet: string
    target: string
    headerRow: number
    oldLast: number
    newLast: number
    firstCol: number
    lastCol: number
    /** The formula's own row, when it sits in the block. */
    ownRow?: number
  }
): string {
  return mapReferences(formula, (ref) => {
    const sheet = (ref.sheet ?? options.sheet).toLowerCase()
    const { from, to } = ref
    if (
      sheet !== options.target.toLowerCase() ||
      !to ||
      from.row === undefined ||
      to.row !== options.oldLast ||
      from.row < options.headerRow ||
      from.row > options.oldLast ||
      (from.col !== undefined && (from.col < options.firstCol || (to.col ?? from.col) > options.lastCol)) ||
      // Across one row (=SUM(B3:D3)), not down the column.
      (from.row === to.row && from.col !== to.col) ||
      // Down to the formula's own row, as running totals and moving averages do.
      (options.ownRow === to.row && !to.rowAbs)
    ) {
      return ref
    }
    return { ...ref, to: { ...to, row: options.newLast } }
  })
}

export interface TableShape {
  name: string
  sheet: string
  headerRow: number
  /** First and last data rows. */
  first: number
  last: number
  totalsRow?: number
  firstCol: number
  lastCol: number
  /** Column names, lower-cased, to column numbers. */
  columns: Map<string, number>
}

const unescapeColumn = (name: string): string => name.replace(/'(?=[[\]#'])/g, '')

/** The items inside a structured reference's brackets. */
function specifiers(inner: string): Array<{ text: string; range: boolean }> {
  if (!inner.startsWith('[')) return [{ text: inner, range: false }]
  const out: Array<{ text: string; range: boolean }> = []
  let range = false
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === ':') range = true
    if (inner[i] !== '[') continue
    let j = i + 1
    for (; j < inner.length && inner[j] !== ']'; j++) if (inner[j] === "'") j++
    out.push({ text: inner.slice(i + 1, j), range })
    range = false
    i = j
  }
  return out
}

function tableRange(table: TableShape, inner: string, row: number): string | null {
  let items = specifiers(inner)
  if (inner.startsWith('@')) {
    const column = inner.slice(1).replace(/^\[|\]$/g, '')
    items = [{ text: '#This Row', range: false }, ...(column ? [{ text: column, range: false }] : [])]
  }
  let rows: { from: number; to: number } = { from: table.first, to: table.last }
  const columns: number[] = []
  for (const { text } of items) {
    switch (text.toLowerCase()) {
      case '':
      case '#data':
        break
      case '#all':
        rows = { from: table.headerRow, to: table.totalsRow ?? table.last }
        break
      case '#headers':
        rows = { from: table.headerRow, to: table.headerRow }
        break
      case '#totals':
        if (table.totalsRow === undefined) return null
        rows = { from: table.totalsRow, to: table.totalsRow }
        break
      case '#this row':
        if (row < table.first || row > table.last) return null
        rows = { from: row, to: row }
        break
      default: {
        const column = table.columns.get(unescapeColumn(text).toLowerCase())
        if (column === undefined) return null
        columns.push(column)
      }
    }
  }
  const firstCol = columns.length ? Math.min(...columns) : table.firstCol
  const lastCol = columns.length ? Math.max(...columns) : table.lastCol
  const range = rangeRef({ from: { row: rows.from, col: firstCol }, to: { row: rows.to, col: lastCol } })
  return `${quoteSheet(table.sheet)}!${range}`
}

/**
 * Rewrite structured references in a formula at `row` into ordinary ones, or
 * return null when one is of a form this does not understand.
 */
export function translateTableReferences(
  formula: string,
  row: number,
  tables: Map<string, TableShape>,
  containing?: TableShape
): string | null {
  let out = ''
  let i = 0
  while (i < formula.length) {
    if (formula[i] === '"') {
      const next = skip(formula, i)
      out += formula.slice(i, next)
      i = next
      continue
    }
    const name = NAME.exec(formula.slice(i))
    if (name) {
      const table = tables.get(name[0].toLowerCase())
      const after = i + name[0].length
      if (table && formula[after] === '[') {
        const close = skip(formula, after)
        const range = tableRange(table, formula.slice(after + 1, close - 1), row)
        if (range === null) return null
        out += range
        i = close
        continue
      }
      if (table && formula[after] !== '(' && formula[after] !== '!') {
        out += tableRange(table, '', row)
        i = after
        continue
      }
      out += name[0]
      i = after
      continue
    }
    // A bare [..] belongs to the table the formula is in.
    if (formula[i] === '[' && containing && formula[i - 1] !== "'") {
      const close = skip(formula, i)
      const range = tableRange(containing, formula.slice(i + 1, close - 1), row)
      if (range === null) return null
      out += range
      i = close
      continue
    }
    if (formula[i] === '[') return null
    out += formula[i]
    i++
  }
  return out
}
