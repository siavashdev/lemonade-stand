// Edits to a workbook. The engine does the structural work (inserting rows, styles,
// charts); this module decides where things go and fixes what the engine leaves:
// ranges that should grow, table formulas in new rows, and formatting.
import { writeFile } from 'node:fs/promises'
import type { Element } from '@xmldom/xmldom'
import type { Engine, EngineCommand } from '../engine'
import { DocumentError } from '../errors'
import { element, elements, NS, OoxmlPackage } from '../ooxml'
import { cellRef, columnName, columnNumber, extendRanges, mapReferences, parseCell, parseRange, quoteSheet, rangeRef, shiftFormula, type Range } from './formulas'
import { cellAt, findSheet, hasContent, readWorkbook, tableByName, type CellData, type SheetData, type TableData, type WorkbookData } from './model'
import { displayValue, headerRow } from './render'

export type SheetValue = string | number | boolean | null

export type SheetOperation =
  | { op: 'set_cells'; sheet?: string; cells: Record<string, SheetValue> }
  | { op: 'append_rows'; sheet?: string; table?: string; rows: Array<Record<string, SheetValue> | SheetValue[]> }
  | { op: 'add_column'; sheet?: string; table?: string; header: string; values?: SheetValue[]; formula?: string; format?: string }
  | { op: 'format'; sheet?: string; range: string; format?: string; bold?: boolean; italic?: boolean; fill?: string; align?: 'left' | 'center' | 'right'; width?: number }
  | { op: 'add_sheet'; name: string; sheet?: string }
  | { op: 'add_chart'; sheet?: string; type?: string; data: string; title?: string; anchor?: string }

export interface SheetEditResult {
  diff: string[]
  notes: string[]
  /** Cells the edit meant to change, by lower-cased sheet name. */
  touched: Map<string, Set<string>>
  /** Ranges whose formatting the edit meant to change. */
  reformatted: Array<{ sheet: string; range: Range }>
  /** Row insertions in the order made: everything at or below `at` moved down. */
  shifts: Array<{ sheet: string; at: number; count: number }>
}

const CHART_TYPES = ['column', 'bar', 'line', 'pie', 'area', 'doughnut', 'scatter']

/** Engine properties for a value, keeping text text and numbers numbers. */
export function cellProps(value: SheetValue, textColumn = false): Record<string, string> {
  if (value === null || value === '') return { clear: 'true' }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new DocumentError('Numbers must be finite.')
    return { value: String(value), type: 'number' }
  }
  if (typeof value === 'boolean') return { value: String(value), type: 'boolean' }
  const text = String(value)
  if (text.length > 1 && text.startsWith('=')) return { formula: text.slice(1) }
  if (textColumn) return { value: text, type: 'string' }
  const trimmed = text.trim()
  const percent = /^-?\d+(\.(\d+))?%$/.exec(trimmed)
  if (percent) {
    return { value: String(Number((Number(trimmed.slice(0, -1)) / 100).toPrecision(15))), type: 'number', numberformat: percent[2] ? `0.${'0'.repeat(Math.min(4, percent[2].length))}%` : '0%' }
  }
  const money = /^(-)?\$\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?$/.exec(trimmed)
  if (money) {
    return { value: `${money[1] ?? ''}${money[2].replace(/,/g, '')}${money[3] ?? ''}`, type: 'number', numberformat: money[3] ? '$#,##0.00' : '$#,##0' }
  }
  if (/^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(trimmed)) return { value: trimmed, type: 'number' }
  const grouped = /^-?[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.exec(trimmed)
  if (grouped) return { value: trimmed.replace(/,/g, ''), type: 'number', numberformat: grouped[2] ? '#,##0.00' : '#,##0' }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) return { value: trimmed, type: 'date' }
  return { value: text, type: 'string' }
}

export async function loadWorkbook(file: string): Promise<WorkbookData> {
  return readWorkbook(await OoxmlPackage.open(file))
}

function describe(book: WorkbookData, cell: CellData | undefined): string {
  if (!hasContent(cell)) return '(empty)'
  return cell!.formula ? `=${cell!.formula}` : displayValue(book, cell!.value, cell!.style)
}

function shown(value: SheetValue): string {
  return value === null ? '(empty)' : String(value)
}

/** A column whose cells above hold text keeps text, so IDs stay IDs. */
function isTextColumn(sheet: SheetData, row: number, col: number, headerAt: number): boolean {
  for (let r = row - 1; r > headerAt; r--) {
    const cell = cellAt(sheet, r, col)
    if (!hasContent(cell)) continue
    return !cell!.formula && typeof cell!.value === 'string' && /^\s*-?\d/.test(cell!.value)
  }
  return false
}

interface Region {
  table?: TableData
  headerRow: number
  /** First data row and the last one that has content (headerRow when none). */
  first: number
  last: number
  /** The last row the data block reserves: a table may end in empty rows. */
  capacity: number
  firstCol: number
  lastCol: number
  headers: Map<number, string>
}

const TOTAL_FUNCTIONS = /\b(SUM|SUBTOTAL|AVERAGE|COUNT|COUNTA|MAX|MIN|AGGREGATE)\s*\(/i

/** Whether a formula adds up the rows above it, rather than the cells of its own row. */
function isTotalFormula(formula: string, sheet: string, row: number, col: number): boolean {
  if (!TOTAL_FUNCTIONS.test(formula)) return false
  if (formula.includes('[')) return !/@|#this row/i.test(formula)
  let ranges = 0
  let above = 0
  mapReferences(formula, (ref) => {
    const { from, to } = ref
    if (!to || (ref.sheet && ref.sheet.toLowerCase() !== sheet.toLowerCase())) return ref
    ranges++
    const columns = from.col === undefined || (Math.min(from.col, to.col!) <= col && col <= Math.max(from.col, to.col!))
    if (columns && from.row !== undefined && Math.max(from.row, to.row!) < row) above++
    return ref
  })
  return above > 0 && above === ranges
}

function isTotalRow(sheet: SheetData, row: number, firstCol: number, lastCol: number): boolean {
  let label: string | undefined
  for (let col = firstCol; col <= lastCol; col++) {
    const cell = cellAt(sheet, row, col)
    if (cell?.formula && isTotalFormula(cell.formula, sheet.name, row, col)) return true
    if (label === undefined && typeof cell?.value === 'string') label = cell.value
  }
  return /^\s*(grand\s+|sub)?totals?\b/i.test(label ?? '')
}

const rowHasContent = (sheet: SheetData, row: number, firstCol: number, lastCol: number): boolean => {
  for (let col = firstCol; col <= lastCol; col++) if (hasContent(cellAt(sheet, row, col))) return true
  return false
}

function headerNames(book: WorkbookData, sheet: SheetData, row: number, firstCol: number, lastCol: number): Map<number, string> {
  const out = new Map<number, string>()
  for (let col = firstCol; col <= lastCol; col++) {
    const cell = cellAt(sheet, row, col)
    out.set(col, hasContent(cell) ? displayValue(book, cell!.value, cell!.style).replace(/^"|"$/g, '') : columnName(col))
  }
  return out
}

/** The table or block of rows an operation works on. */
export function findRegion(book: WorkbookData, sheet: SheetData, tableName?: string, keys: string[] = []): Region {
  let table: TableData | undefined
  if (tableName) {
    table = sheet.tables.find((t) => t.name.toLowerCase() === tableName.toLowerCase())
    if (!table) throw new DocumentError(`Sheet "${sheet.name}" has no table "${tableName}". Tables: ${sheet.tables.map((t) => t.name).join(', ') || 'none'}.`)
  } else if (sheet.tables.length === 1) {
    table = sheet.tables[0]
  } else if (sheet.tables.length > 1) {
    const fitting = sheet.tables.filter((t) => keys.every((k) => t.columns.has(k.toLowerCase())))
    if (keys.length && fitting.length === 1) table = fitting[0]
    else throw new DocumentError(`Sheet "${sheet.name}" has several tables; name one with "table": ${sheet.tables.map((t) => t.name).join(', ')}.`)
  }
  if (table) {
    let last = table.headerRow
    for (let r = table.first; r <= table.last; r++) if (rowHasContent(sheet, r, table.firstCol, table.lastCol)) last = r
    return {
      table,
      headerRow: table.headerRow,
      first: table.first,
      last,
      capacity: table.last,
      firstCol: table.firstCol,
      lastCol: table.lastCol,
      headers: headerNames(book, sheet, table.headerRow, table.firstCol, table.lastCol)
    }
  }

  const header = headerRow(sheet)
  if (header === null) throw new DocumentError(`Sheet "${sheet.name}" is empty. Use set_cells to write headings first.`)
  const columns = [...sheet.cells.values()].filter((c) => c.row === header && hasContent(c)).map((c) => c.col).sort((a, b) => a - b)
  const firstCol = columns[0]
  let lastCol = firstCol
  while (columns.includes(lastCol + 1)) lastCol++
  let last = header
  for (let r = header + 1; rowHasContent(sheet, r, firstCol, lastCol) && !isTotalRow(sheet, r, firstCol, lastCol); r++) last = r
  return { headerRow: header, first: header + 1, last, capacity: last, firstCol, lastCol, headers: headerNames(book, sheet, header, firstCol, lastCol) }
}

function columnFor(region: Region, key: string): number {
  const wanted = key.trim().toLowerCase()
  for (const [col, name] of region.headers) if (name.trim().toLowerCase() === wanted) return col
  if (/^[a-z]{1,3}$/i.test(key)) {
    const col = columnNumber(key)
    if (col >= region.firstCol && col <= region.lastCol) return col
  }
  throw new DocumentError(`There is no column "${key}". Columns: ${[...region.headers].map(([c, n]) => `${columnName(c)}=${n}`).join(', ')}.`)
}

function touch(result: SheetEditResult, sheet: string, ref: string): void {
  const key = sheet.toLowerCase()
  if (!result.touched.has(key)) result.touched.set(key, new Set())
  result.touched.get(key)!.add(ref)
}

/** Edit the workbook XML that the engine does not handle. */
async function patch(file: string, change: (pkg: OoxmlPackage, book: WorkbookData) => Promise<void>): Promise<void> {
  const pkg = await OoxmlPackage.open(file)
  await change(pkg, await readWorkbook(pkg))
  await writeFile(file, await pkg.toBuffer())
}

function rowElement(root: Element, row: number): Element | undefined {
  return elements(element(root, 'sheetData')!, 'row').find((r) => Number(r.getAttribute('r')) === row)
}

/** Grow the ranges that stop at the old last row: table, validation, formats, charts, names. */
async function extendEverything(
  pkg: OoxmlPackage,
  sheet: SheetData,
  block: { headerRow: number; oldLast: number; newLast: number; firstCol: number; lastCol: number }
): Promise<void> {
  const grow = (range: Range): Range =>
    range.to.row === block.oldLast && range.from.row >= block.headerRow && range.from.col >= block.firstCol && range.to.col <= block.lastCol
      ? { from: range.from, to: { row: block.newLast, col: range.to.col } }
      : range
  const sqref = (value: string): string => value.split(/\s+/).map((part) => {
    const range = parseRange(part)
    return range ? rangeRef(grow(range)) : part
  }).join(' ')

  const root = (await pkg.xml(sheet.part))!.documentElement!
  for (const name of ['dataValidation', 'conditionalFormatting']) {
    for (const node of Array.from(root.getElementsByTagNameNS(NS.s, name))) {
      const value = node.getAttribute('sqref')
      if (value) node.setAttribute('sqref', sqref(value))
    }
  }
  // Newer validations and formats live in extensions, with the range as text.
  for (const node of Array.from(root.getElementsByTagName('xm:sqref'))) node.textContent = sqref(node.textContent ?? '')
  pkg.changed(sheet.part)

  const extend = (formula: string, sheetName: string): string =>
    extendRanges(formula, { sheet: sheetName, target: sheet.name, ...block })
  for (const part of pkg.names().filter((n) => /\/charts\/chart\d*\.xml$/.test(n))) {
    const doc = (await pkg.xml(part))!
    for (const f of Array.from(doc.getElementsByTagName('c:f'))) f.textContent = extend(f.textContent ?? '', '')
    pkg.changed(part)
  }
  const workbook = (await pkg.xml('xl/workbook.xml'))!.documentElement!
  for (const name of Array.from(workbook.getElementsByTagNameNS(NS.s, 'definedName'))) {
    name.textContent = extend(name.textContent ?? '', '')
  }
  pkg.changed('xl/workbook.xml')
}

async function setTableRef(pkg: OoxmlPackage, table: TableData, ref: Range): Promise<void> {
  const root = (await pkg.xml(table.part))!.documentElement!
  root.setAttribute('ref', rangeRef(ref))
  const filter = element(root, 'autoFilter')
  if (filter) {
    const totals = table.totalsRow !== undefined ? 1 : 0
    filter.setAttribute('ref', rangeRef({ from: ref.from, to: { row: ref.to.row - totals, col: ref.to.col } }))
  }
  pkg.changed(table.part)
}

/** Give new cells the style of the row above them, keeping a number format they brought. */
function copyStyle(book: WorkbookData, root: Element, source: number, target: number, cols: number[]): void {
  const from = rowElement(root, source)
  const to = rowElement(root, target)
  if (!from || !to) return
  for (const attribute of ['ht', 'customHeight', 's', 'customFormat']) {
    const value = from.getAttribute(attribute)
    if (value) to.setAttribute(attribute, value)
  }
  const styleOf = (row: Element, col: number, r: number): Element | undefined =>
    elements(row, 'c').find((c) => c.getAttribute('r') === cellRef(r, col))
  for (const col of cols) {
    const template = styleOf(from, col, source)?.getAttribute('s')
    const cell = styleOf(to, col, target)
    if (!template || !cell) continue
    const own = Number(cell.getAttribute('s') ?? 0)
    if (own && book.format(Number(template)) === 'General' && book.format(own) !== 'General') continue
    cell.setAttribute('s', template)
  }
}

async function appendRows(file: string, engine: Engine, op: Extract<SheetOperation, { op: 'append_rows' }>, result: SheetEditResult): Promise<void> {
  if (!Array.isArray(op.rows) || op.rows.length === 0) throw new DocumentError('append_rows needs "rows".')
  let book = await loadWorkbook(file)
  let sheet = findSheet(book, op.sheet)
  const keys = [...new Set(op.rows.flatMap((row) => (Array.isArray(row) || !row ? [] : Object.keys(row))))]
  const region = findRegion(book, sheet, op.table, keys)
  const values = op.rows.map((row, i) => {
    if (Array.isArray(row)) {
      if (row.length > region.lastCol - region.firstCol + 1) throw new DocumentError(`Row ${i + 1} has more values than there are columns.`)
      return new Map(row.map((v, c) => [region.firstCol + c, v]))
    }
    if (!row || typeof row !== 'object') throw new DocumentError('Each row is an object of column names to values, or a list.')
    return new Map(Object.entries(row).map(([key, v]) => [columnFor(region, key), v]))
  })

  const count = values.length
  const newLast = Math.max(region.capacity, region.last + count)
  const extra = newLast - region.capacity
  const below = [...sheet.cells.values()].some((c) => c.row > region.capacity && hasContent(c))
  const name = sheet.name
  if (extra > 0 && below) {
    const at = region.capacity + 1
    await engine.batch(file, Array.from({ length: extra }, () => ({ command: 'add' as const, parent: `/${name}`, type: 'row', index: at - 1 })))
    result.shifts.push({ sheet: name, at, count: extra })
    // Cells already recorded as changed move down with the rows.
    for (const entry of result.reformatted) {
      if (entry.sheet.toLowerCase() !== name.toLowerCase()) continue
      const { from, to } = entry.range
      entry.range = { from: { row: from.row >= at ? from.row + extra : from.row, col: from.col }, to: { row: to.row >= at ? to.row + extra : to.row, col: to.col } }
    }
    const touched = result.touched.get(name.toLowerCase())
    if (touched) {
      result.touched.set(name.toLowerCase(), new Set([...touched].map((ref) => {
        const cell = parseCell(ref)!
        return cellRef(cell.row >= at ? cell.row + extra : cell.row, cell.col)
      })))
    }
    book = await loadWorkbook(file)
    sheet = findSheet(book, name)
  }

  const template = region.last > region.headerRow ? region.last : undefined
  const commands: EngineCommand[] = []
  const rows: number[] = []
  values.forEach((given, i) => {
    const row = region.last + 1 + i
    rows.push(row)
    const written: string[] = []
    for (let col = region.firstCol; col <= region.lastCol; col++) {
      const ref = cellRef(row, col)
      let props: Record<string, string> | undefined
      if (given.has(col)) {
        const value = given.get(col) ?? null
        if (value !== null && value !== '') props = cellProps(value, isTextColumn(sheet, row, col, region.headerRow))
      } else {
        const above = template ? cellAt(sheet, template, col) : undefined
        const calculated = region.table?.columnFormulas[col - region.firstCol]
        if (above?.formula) props = { formula: shiftFormula(above.formula, row - template!) }
        // A table stores its column formula as the first data row has it.
        else if (calculated) props = { formula: shiftFormula(calculated, row - region.first) }
      }
      if (!props) continue
      commands.push({ command: 'set', path: `/${name}/${ref}`, props })
      touch(result, name, ref)
      written.push(`${region.headers.get(col)}=${props.formula ? `=${props.formula}` : shown(given.get(col) ?? null)}`)
    }
    result.diff.push(`+ ${name}!row ${row}: ${written.join(' | ')}`)
  })

  // Totals and other formulas that stopped at the old last row now include the new ones.
  const newRows = new Set(rows)
  const block = { headerRow: region.headerRow, newLast, firstCol: region.firstCol, lastCol: region.lastCol }
  const oldEnds = [...new Set([region.last, region.capacity])].filter((r) => r > region.headerRow)
  for (const other of book.sheets) {
    for (const [ref, cell] of other.cells) {
      if (!cell.formula || (other.name === name && newRows.has(cell.row))) continue
      const inBlock = other.name === name && cell.row > region.headerRow && cell.row <= Math.max(region.last, region.capacity)
      let formula = cell.formula
      for (const oldLast of oldEnds) {
        formula = extendRanges(formula, { sheet: other.name, target: name, ...block, oldLast, ownRow: inBlock ? cell.row : undefined })
      }
      if (formula === cell.formula) continue
      commands.push({ command: 'set', path: `/${other.name}/${ref}`, props: { formula } })
      touch(result, other.name, ref)
      result.diff.push(`~ ${other.name}!${ref}: =${cell.formula} → =${formula}`)
    }
  }
  await engine.batch(file, commands)

  await patch(file, async (pkg, after) => {
    const current = findSheet(after, name)
    const root = (await pkg.xml(current.part))!.documentElement!
    if (template) {
      const cols = [...region.headers.keys()]
      for (const row of rows) copyStyle(after, root, template, row, cols)
      pkg.changed(current.part)
    }
    if (region.table) {
      const table = tableByName(after, region.table.name)!
      const totals = region.table.totalsRow !== undefined ? 1 : 0
      await setTableRef(pkg, table, { from: table.ref.from, to: { row: newLast + totals, col: table.ref.to.col } })
    }
    for (const oldLast of oldEnds) await extendEverything(pkg, current, { ...block, oldLast })
  })
}

async function addColumn(file: string, engine: Engine, op: Extract<SheetOperation, { op: 'add_column' }>, result: SheetEditResult): Promise<void> {
  if (typeof op.header !== 'string' || !op.header.trim()) throw new DocumentError('add_column needs "header".')
  const book = await loadWorkbook(file)
  const sheet = findSheet(book, op.sheet)
  const region = findRegion(book, sheet, op.table)
  const col = region.lastCol + 1
  const last = Math.max(region.last, region.table ? region.table.ref.to.row : region.last)
  for (let row = region.headerRow; row <= last; row++) {
    if (hasContent(cellAt(sheet, row, col))) {
      throw new DocumentError(`Column ${columnName(col)} already has content at ${cellRef(row, col)}. Use set_cells instead.`)
    }
  }
  if (region.table?.columns.has(op.header.trim().toLowerCase())) throw new DocumentError(`The table already has a column "${op.header}".`)
  const commands: EngineCommand[] = [{ command: 'set', path: `/${sheet.name}/${cellRef(region.headerRow, col)}`, props: { value: op.header, type: 'string' } }]
  touch(result, sheet.name, cellRef(region.headerRow, col))
  let widest = op.header.length
  for (let row = region.first; row <= region.last; row++) {
    const i = row - region.first
    let props: Record<string, string> | undefined
    if (op.formula) {
      const source = op.formula.replace(/^=/, '')
      const formula = source.includes('{row}') ? source.replace(/\{row\}/g, String(row)) : shiftFormula(source, i)
      props = { formula }
    } else if (op.values && i < op.values.length) {
      props = cellProps(op.values[i])
      widest = Math.max(widest, String(op.values[i] ?? '').length)
    }
    if (op.format) props = { ...props, numberformat: op.format }
    if (!props) continue
    commands.push({ command: 'set', path: `/${sheet.name}/${cellRef(row, col)}`, props })
    touch(result, sheet.name, cellRef(row, col))
  }
  commands.push({ command: 'set', path: `/${sheet.name}/col[${columnName(col)}]`, props: { width: String(Math.min(40, Math.max(10, widest + 3))) } })
  await engine.batch(file, commands)

  await patch(file, async (pkg, after) => {
    const current = findSheet(after, sheet.name)
    const root = (await pkg.xml(current.part))!.documentElement!
    const header = rowElement(root, region.headerRow)
    const cells = header ? elements(header, 'c') : []
    const previous = cells.find((c) => c.getAttribute('r') === cellRef(region.headerRow, col - 1))
    const added = cells.find((c) => c.getAttribute('r') === cellRef(region.headerRow, col))
    const style = previous?.getAttribute('s')
    if (style && added) {
      added.setAttribute('s', style)
      pkg.changed(current.part)
    }
    if (region.table) {
      const table = tableByName(after, region.table.name)!
      const doc = (await pkg.xml(table.part))!
      const columns = element(doc.documentElement!, 'tableColumns')!
      const all = elements(columns, 'tableColumn')
      if (all.length < col - table.firstCol + 1) {
        const column = doc.createElementNS(NS.s, columns.prefix ? `${columns.prefix}:tableColumn` : 'tableColumn')
        column.setAttribute('id', String(Math.max(...all.map((c) => Number(c.getAttribute('id')))) + 1))
        column.setAttribute('name', op.header)
        columns.appendChild(column)
        columns.setAttribute('count', String(all.length + 1))
      }
      await setTableRef(pkg, table, { from: table.ref.from, to: { row: table.ref.to.row, col } })
    }
  })
  result.diff.push(`+ ${sheet.name}!${columnName(col)}: "${op.header}"${op.formula ? ` (formula ${op.formula})` : ''} for rows ${region.first}-${region.last}`)
}

function assertNotMergedAway(sheet: SheetData, ref: string): void {
  const { row, col } = parseCell(ref)!
  const merged = sheet.merged.find((m) => row >= m.from.row && row <= m.to.row && col >= m.from.col && col <= m.to.col)
  if (merged && (merged.from.row !== row || merged.from.col !== col)) {
    throw new DocumentError(`${ref} is inside the merged cells ${rangeRef(merged)}; write to ${cellRef(merged.from.row, merged.from.col)}.`)
  }
}

export function checkSheetName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name.length > 31 || /[[\]:*?/\\]/.test(name)) {
    throw new DocumentError('A sheet name is 1-31 characters without [ ] : * ? / \\.')
  }
  return name.trim()
}

/** "Sheet!B2" names its sheet, which must agree with "sheet" when both are given. */
function addressed(text: string, sheet: string | undefined): { sheet: string | undefined; ref: string } {
  const m = /^(?:'((?:[^']|'')*)'|([^'!]+))!(.*)$/.exec(text.trim())
  if (!m) return { sheet, ref: text.trim() }
  const named = (m[1]?.replace(/''/g, "'") ?? m[2]).trim()
  if (sheet && sheet.trim().toLowerCase() !== named.toLowerCase()) {
    throw new DocumentError(`"${text}" is on sheet "${named}", but "sheet" says "${sheet}".`)
  }
  return { sheet: named, ref: m[3] }
}

export async function editWorkbook(file: string, engine: Engine, operations: SheetOperation[]): Promise<SheetEditResult> {
  if (!Array.isArray(operations) || operations.length === 0) throw new DocumentError('Give at least one operation.')
  const result: SheetEditResult = { diff: [], notes: [], touched: new Map(), reformatted: [], shifts: [] }
  for (const [index, op] of operations.entries()) {
    try {
      switch (op.op) {
        case 'set_cells': {
          const entries = Object.entries(op.cells ?? {})
          if (!entries.length) throw new DocumentError('set_cells needs "cells", such as {"B3": 350}.')
          const book = await loadWorkbook(file)
          const commands = entries.map(([key, value]): EngineCommand => {
            const target = addressed(key, op.sheet)
            const sheet = findSheet(book, target.sheet)
            const address = parseCell(target.ref)
            if (!address) throw new DocumentError(`"${key}" is not a cell like B3.`)
            const ref = cellRef(address.row, address.col)
            assertNotMergedAway(sheet, ref)
            const before = describe(book, sheet.cells.get(ref))
            result.diff.push(`${sheet.name}!${ref}: ${before} → ${shown(value)}`)
            touch(result, sheet.name, ref)
            const textColumn = isTextColumn(sheet, address.row, address.col, headerRow(sheet) ?? 0)
            return { command: 'set', path: `/${sheet.name}/${ref}`, props: cellProps(value, textColumn) }
          })
          await engine.batch(file, commands)
          break
        }
        case 'append_rows':
          await appendRows(file, engine, op, result)
          break
        case 'add_column':
          await addColumn(file, engine, op, result)
          break
        case 'format': {
          const target = addressed(String(op.range ?? ''), op.sheet)
          const range = parseRange(target.ref)
          if (!range) throw new DocumentError('format needs "range", such as B2:B9.')
          const book = await loadWorkbook(file)
          const sheet = findSheet(book, target.sheet)
          const props: Record<string, string> = {}
          if (op.format) props.numberformat = op.format
          if (op.bold !== undefined) props['font.bold'] = String(op.bold)
          if (op.italic !== undefined) props['font.italic'] = String(op.italic)
          if (op.fill) props.fill = op.fill.replace(/^#/, '')
          if (op.align) props['alignment.horizontal'] = op.align
          const commands: EngineCommand[] = []
          if (Object.keys(props).length) commands.push({ command: 'set', path: `/${sheet.name}/${rangeRef(range)}`, props })
          if (op.width !== undefined) {
            for (let col = range.from.col; col <= range.to.col; col++) {
              commands.push({ command: 'set', path: `/${sheet.name}/col[${columnName(col)}]`, props: { width: String(op.width) } })
            }
          }
          if (!commands.length) throw new DocumentError('format needs at least one of format, bold, italic, fill, align or width.')
          await engine.batch(file, commands)
          if (op.format) result.reformatted.push({ sheet: sheet.name, range })
          const changes = [op.format, op.bold !== undefined && (op.bold ? 'bold' : 'not bold'), op.italic !== undefined && 'italic', op.fill && `fill ${op.fill}`, op.align, op.width !== undefined && `width ${op.width}`]
          result.diff.push(`~ ${sheet.name}!${rangeRef(range)}: ${changes.filter(Boolean).join(', ')}`)
          break
        }
        case 'add_sheet': {
          // Small models often name the new sheet with "sheet".
          const name = checkSheetName(op.name ?? op.sheet)
          const book = await loadWorkbook(file)
          if (book.sheets.some((s) => s.name.toLowerCase() === name.toLowerCase())) throw new DocumentError(`There is already a sheet "${name}".`)
          await engine.batch(file, [{ command: 'add', parent: '/', type: 'sheet', props: { name } }])
          result.diff.push(`+ sheet "${name}"`)
          break
        }
        case 'add_chart': {
          const type = (op.type ?? 'column').toLowerCase()
          if (!CHART_TYPES.includes(type)) throw new DocumentError(`Chart types: ${CHART_TYPES.join(', ')}.`)
          const source = addressed(String(op.data ?? ''), op.sheet)
          const data = parseRange(source.ref)
          if (!data || data.to.col <= data.from.col || data.to.row <= data.from.row) {
            throw new DocumentError('add_chart needs "data": a range with labels in the first column, a header row and at least one value column.')
          }
          const book = await loadWorkbook(file)
          const sheet = findSheet(book, source.sheet)
          const prefix = `${quoteSheet(sheet.name)}!`
          const anchor = op.anchor ?? `${columnName(sheet.maxCol + 2)}${data.from.row}:${columnName(sheet.maxCol + 9)}${data.from.row + 15}`
          await engine.batch(file, [{
            command: 'add',
            parent: `/${sheet.name}`,
            type: 'chart',
            props: {
              chartType: type,
              dataRange: `${prefix}${rangeRef({ from: { row: data.from.row, col: data.from.col + 1 }, to: data.to })}`,
              categories: `${prefix}${rangeRef({ from: { row: data.from.row + 1, col: data.from.col }, to: { row: data.to.row, col: data.from.col } })}`,
              anchor,
              ...(op.title ? { title: op.title } : {})
            }
          }])
          result.diff.push(`+ ${type} chart of ${sheet.name}!${rangeRef(data)}${op.title ? ` titled "${op.title}"` : ''}`)
          break
        }
        default:
          throw new DocumentError(`Unknown operation "${(op as { op: unknown }).op}".`)
      }
    } catch (error) {
      if (error instanceof DocumentError && operations.length > 1) {
        throw new DocumentError(`Operation ${index + 1} (${op.op}): ${error.message} Nothing was changed.`)
      }
      throw error
    }
  }
  return result
}
