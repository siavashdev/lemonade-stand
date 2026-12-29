// New workbooks: headings, typed rows, formulas, totals, a table, frozen header,
// column widths and charts.
import type { Engine, EngineCommand } from '../engine'
import { DocumentError } from '../errors'
import { cellProps, checkSheetName, type SheetValue } from './edit'
import { columnName, parseRange, quoteSheet, shiftFormula } from './formulas'

export type ColumnType = 'text' | 'number' | 'currency' | 'percent' | 'date'

export interface ColumnSpec {
  header: string
  type?: ColumnType
  format?: string
  /** For every data row, written for row 2 (such as =B2*C2) or with {row}. */
  formula?: string
}

export interface ChartSpec {
  type?: string
  title?: string
  /** Value columns by header; numeric ones when left out. */
  columns?: string[]
}

export interface SheetSpec {
  name: string
  columns?: Array<string | ColumnSpec>
  rows?: Array<SheetValue[] | Record<string, SheetValue>>
  /** Columns summed in a totals row. */
  totals?: string[]
  charts?: ChartSpec[]
  /** Rows came from a file, so text starting with "=" stays text. */
  literal?: boolean
}

export const MAX_NEW_CELLS = 100_000
const FORMATS: Partial<Record<ColumnType, string>> = { currency: '$#,##0.00', percent: '0.0%', date: 'yyyy-mm-dd' }
const CHART_TYPES = ['column', 'bar', 'line', 'pie', 'area', 'doughnut', 'scatter']

interface Column extends ColumnSpec {
  header: string
}

function columnsOf(sheet: SheetSpec): Column[] {
  let columns: Column[] = (sheet.columns ?? []).map((c) => (typeof c === 'string' ? { header: c } : { ...c }))
  if (!columns.length) {
    const keys = [...new Set((sheet.rows ?? []).flatMap((r) => (Array.isArray(r) || !r ? [] : Object.keys(r))))]
    columns = keys.map((header) => ({ header }))
  }
  if (!columns.length) throw new DocumentError(`Sheet "${sheet.name}" needs "columns" (or rows given as objects).`)
  const seen = new Set<string>()
  return columns.map((column) => {
    let header = String(column.header ?? '').trim() || 'Column'
    for (let n = 2; seen.has(header.toLowerCase()); n++) header = `${column.header} (${n})`
    seen.add(header.toLowerCase())
    return { ...column, header }
  })
}

function propsFor(value: SheetValue, type: ColumnType | undefined, literal = false): Record<string, string> | null {
  if (value === null || value === undefined || value === '') return null
  if (type === 'text' || (literal && typeof value === 'string' && value.startsWith('='))) return { value: String(value), type: 'string' }
  return cellProps(value)
}

function rowValues(row: SheetValue[] | Record<string, SheetValue>, columns: Column[], sheet: string, index: number): SheetValue[] {
  if (Array.isArray(row)) {
    if (row.length > columns.length) throw new DocumentError(`Sheet "${sheet}" row ${index + 1} has more values than columns.`)
    return row
  }
  if (!row || typeof row !== 'object') throw new DocumentError('Each row is a list of values or an object of column names to values.')
  const byName = new Map(Object.entries(row).map(([k, v]) => [k.trim().toLowerCase(), v]))
  const unknown = [...byName.keys()].filter((k) => !columns.some((c) => c.header.toLowerCase() === k))
  if (unknown.length) throw new DocumentError(`Sheet "${sheet}" has no column "${unknown[0]}".`)
  return columns.map((c) => byName.get(c.header.toLowerCase()) ?? null)
}

export async function createWorkbook(file: string, engine: Engine, sheets: SheetSpec[]): Promise<string[]> {
  if (!Array.isArray(sheets) || sheets.length === 0) throw new DocumentError('Give at least one sheet in "sheets".')
  const names = sheets.map((s) => checkSheetName(s?.name))
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw new DocumentError('Sheet names must differ.')
  const cells = sheets.reduce((sum, s) => sum + (s.rows?.length ?? 0) * Math.max(1, s.columns?.length ?? 1), 0)
  if (cells > MAX_NEW_CELLS) throw new DocumentError(`That is more than ${MAX_NEW_CELLS} cells; split the data into smaller files.`)

  await engine.create(file)
  const commands: EngineCommand[] = []
  const summary: string[] = []
  sheets.forEach((_, i) => {
    if (i === 0) commands.push({ command: 'set', path: '/Sheet1', props: { name: names[0] } })
    else commands.push({ command: 'add', parent: '/', type: 'sheet', props: { name: names[i] } })
  })

  sheets.forEach((sheet, s) => {
    const name = names[s]
    const columns = columnsOf(sheet)
    const rows = (sheet.rows ?? []).map((row, i) => rowValues(row, columns, name, i))
    const lastData = rows.length + 1
    const at = (col: number, row: number): string => `/${name}/${columnName(col)}${row}`
    const widths = columns.map((c) => c.header.length)

    columns.forEach((column, c) => {
      commands.push({ command: 'set', path: at(c + 1, 1), props: { value: column.header, type: 'string', 'font.bold': 'true' } })
    })
    rows.forEach((row, r) => {
      columns.forEach((column, c) => {
        let props: Record<string, string> | null
        if (column.formula && (row[c] === null || row[c] === undefined)) {
          const source = column.formula.replace(/^=/, '')
          props = { formula: source.includes('{row}') ? source.replace(/\{row\}/g, String(r + 2)) : shiftFormula(source, r) }
        } else {
          props = propsFor(row[c], column.type, sheet.literal)
        }
        if (!props) return
        widths[c] = Math.max(widths[c], String(row[c] ?? '').length)
        commands.push({ command: 'set', path: at(c + 1, r + 2), props })
      })
    })

    const formatOf = (column: Column): string | undefined => column.format ?? (column.type ? FORMATS[column.type] : undefined)
    const totals = (sheet.totals ?? []).map((header) => {
      const c = columns.findIndex((col) => col.header.toLowerCase() === String(header).toLowerCase())
      if (c < 0) throw new DocumentError(`Sheet "${name}" has no column "${header}" to total.`)
      return c
    })
    const totalRow = totals.length && rows.length ? lastData + 1 : undefined
    if (totalRow) {
      if (!totals.includes(0)) commands.push({ command: 'set', path: at(1, totalRow), props: { value: 'Total', type: 'string', 'font.bold': 'true' } })
      for (const c of totals) {
        commands.push({ command: 'set', path: at(c + 1, totalRow), props: { formula: `SUM(${columnName(c + 1)}2:${columnName(c + 1)}${lastData})`, 'font.bold': 'true' } })
      }
    }
    columns.forEach((column, c) => {
      const format = formatOf(column)
      if (format && rows.length) {
        commands.push({ command: 'set', path: `/${name}/${columnName(c + 1)}2:${columnName(c + 1)}${totalRow ?? lastData}`, props: { numberformat: format } })
      }
      const width = Math.min(50, Math.max(format ? 12 : 10, widths[c] + 3))
      commands.push({ command: 'set', path: `/${name}/col[${columnName(c + 1)}]`, props: { width: String(width) } })
    })
    commands.push({ command: 'set', path: `/${name}`, props: { freeze: 'A2' } })
    if (rows.length) {
      commands.push({
        command: 'add',
        parent: `/${name}`,
        type: 'table',
        props: { ref: `A1:${columnName(columns.length)}${lastData}`, name: `Table${s + 1}`, style: 'TableStyleMedium2' }
      })
    }

    let charts = 0
    for (const chart of sheet.charts ?? []) {
      const type = (chart.type ?? 'column').toLowerCase()
      if (!CHART_TYPES.includes(type)) throw new DocumentError(`Chart types: ${CHART_TYPES.join(', ')}.`)
      if (!rows.length || columns.length < 2) throw new DocumentError('A chart needs data rows and at least two columns.')
      const numericColumns = columns.flatMap((column, c) => {
        const numeric = column.formula || ['number', 'currency', 'percent'].includes(column.type ?? '') || typeof rows[0][c] === 'number'
        return c > 0 && numeric ? [c] : []
      })
      // The named columns, or those of a range of cells; the first column labels the chart.
      const values = chart.columns?.length
        ? [...new Set(chart.columns.flatMap((entry) => {
            const header = String(entry).toLowerCase()
            const c = columns.findIndex((col) => col.header.toLowerCase() === header)
            if (c >= 0) return [c]
            const range = parseRange(String(entry).replace(/^.*!/, ''))
            if (!range) throw new DocumentError(`Sheet "${name}" has no column "${entry}" to chart.`)
            return columns.flatMap((_, i) => (i + 1 >= range.from.col && i + 1 <= range.to.col ? [i] : []))
          }))].filter((c) => c > 0)
        : numericColumns.slice(-1)
      if (!values.length) throw new DocumentError('There is no numeric column to chart; name one in "columns".')
      const prefix = `${quoteSheet(name)}!`
      const top = 1 + charts * 17
      const first = Math.min(...values) + 1
      const last = Math.max(...values) + 1
      if (last - first + 1 !== new Set(values).size) throw new DocumentError('The columns of one chart must be next to each other.')
      commands.push({
        command: 'add',
        parent: `/${name}`,
        type: 'chart',
        props: {
          chartType: type,
          dataRange: `${prefix}${columnName(first)}1:${columnName(last)}${lastData}`,
          categories: `${prefix}A2:A${lastData}`,
          anchor: `${columnName(columns.length + 2)}${top}:${columnName(columns.length + 9)}${top + 15}`,
          ...(chart.title ? { title: chart.title } : {})
        }
      })
      charts++
    }

    summary.push(
      `+ sheet "${name}": ${columns.map((c) => c.header).join(' | ')}; ${rows.length} rows` +
        `${totalRow ? `; totals for ${totals.map((c) => columns[c].header).join(', ')}` : ''}${charts ? `; ${charts} chart${charts > 1 ? 's' : ''}` : ''}`
    )
    for (const row of rows.slice(0, 3)) summary.push(`    ${row.map((v) => v ?? '').join(' | ')}`)
    if (rows.length > 3) summary.push(`    … ${rows.length - 3} more rows`)
  })

  await engine.batch(file, commands)
  return summary
}

/** Comma, semicolon or tab separated text, with quoted fields. */
export function parseCsv(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '')
  const firstLine = clean.split(/\r?\n/, 1)[0].replace(/"[^"]*"/g, '')
  const delimiter = [',', ';', '\t'].reduce((best, d) => (firstLine.split(d).length > firstLine.split(best).length ? d : best), ',')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]
    if (quoted) {
      if (c === '"' && clean[i + 1] === '"') {
        field += '"'
        i++
      } else if (c === '"') quoted = false
      else field += c
    } else if (c === '"' && field === '') quoted = true
    else if (c === delimiter) {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && clean[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += c
  }
  if (field !== '' || row.length) rows.push([...row, field])
  return rows.filter((r) => r.some((f) => f !== ''))
}

/** Headings and rows from a CSV, TSV or JSON data file. */
export function parseDataFile(text: string, name: string): { columns: string[]; rows: SheetValue[][] } {
  if (/\.json$/i.test(name)) {
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      throw new DocumentError(`${name} is not valid JSON.`)
    }
    if (!Array.isArray(data) || !data.length) throw new DocumentError(`${name} must hold a list of rows.`)
    if (data.every(Array.isArray)) {
      const [header, ...rows] = data as SheetValue[][]
      return { columns: header.map(String), rows }
    }
    const columns = [...new Set(data.flatMap((r) => Object.keys((r ?? {}) as object)))]
    const scalar = (v: unknown): SheetValue => (v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : (v as SheetValue))
    return { columns, rows: data.map((r) => columns.map((c) => scalar((r as Record<string, unknown>)[c]))) }
  }
  const [header, ...rows] = parseCsv(text)
  if (!header) throw new DocumentError(`${name} is empty.`)
  return { columns: header, rows }
}
