// Reading an .xlsx: cells with their formulas, cached values and number formats,
// tables, merged ranges and names. Writing goes through the engine (edit.ts).
import type { Element } from '@xmldom/xmldom'
import { DocumentError } from '../errors'
import { element, elements, OoxmlPackage, REL_TYPE } from '../ooxml'
import { cellRef, parseCell, parseRange, shiftFormula, type Range, type TableShape } from './formulas'

export const WORKBOOK_PART = 'xl/workbook.xml'

export interface CellData {
  row: number
  col: number
  value: string | number | boolean | null
  /** Without the leading "=". */
  formula: string | null
  style: number
  /** An error value such as #DIV/0!. */
  error?: boolean
}

export interface TableData extends TableShape {
  part: string
  ref: Range
  columnFormulas: Array<string | undefined>
}

export interface SheetData {
  name: string
  part: string
  hidden: boolean
  cells: Map<string, CellData>
  /** The numbers of the <row> elements present, in order. */
  storedRows: number[]
  maxRow: number
  maxCol: number
  tables: TableData[]
  merged: Range[]
  charts: number
}

export interface WorkbookData {
  pkg: OoxmlPackage
  sheets: SheetData[]
  definedNames: Array<{ name: string; value: string }>
  /** The number format code of a cell style index. */
  format: (style: number) => string
  date1904: boolean
}

const BUILTIN_FORMATS: Record<number, string> = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '$#,##0_);($#,##0)', 6: '$#,##0_);[Red]($#,##0)',
  7: '$#,##0.00_);($#,##0.00)', 8: '$#,##0.00_);[Red]($#,##0.00)', 9: '0%', 10: '0.00%', 11: '0.00E+00',
  12: '# ?/?', 13: '# ??/??', 14: 'm/d/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yy h:mm', 37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)', 41: '_(* #,##0_)', 42: '_($* #,##0_)', 43: '_(* #,##0.00_)',
  44: '_($* #,##0.00_)', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@'
}

export function isDateFormat(code: string): boolean {
  if (/^general$/i.test(code)) return false
  return /[ymdhs]/i.test(code.replace(/"[^"]*"/g, '').replace(/\\./g, '').replace(/\[(?![hms]+\])[^\]]*\]/gi, '').replace(/[_*]./g, ''))
}

function richText(node: Element): string {
  const runs = elements(node, 'r')
  const parts = runs.length ? runs.map((r) => element(r, 't')) : [element(node, 't')]
  return parts.map((t) => t?.textContent ?? '').join('')
}

async function sharedStrings(pkg: OoxmlPackage): Promise<string[]> {
  const rel = (await pkg.relationships(WORKBOOK_PART)).find((r) => r.type === REL_TYPE.sharedStrings)
  const root = rel ? (await pkg.xml(rel.target))?.documentElement : undefined
  return root ? elements(root, 'si').map(richText) : []
}

async function formats(pkg: OoxmlPackage): Promise<(style: number) => string> {
  const root = (await pkg.xml('xl/styles.xml'))?.documentElement
  const custom = new Map<number, string>()
  for (const fmt of root ? elements(element(root, 'numFmts') ?? root, 'numFmt') : []) {
    custom.set(Number(fmt.getAttribute('numFmtId')), fmt.getAttribute('formatCode') ?? '')
  }
  const xfs = root ? elements(element(root, 'cellXfs') ?? root, 'xf').map((xf) => Number(xf.getAttribute('numFmtId') ?? 0)) : []
  return (style) => {
    const id = xfs[style] ?? 0
    return custom.get(id) ?? BUILTIN_FORMATS[id] ?? 'General'
  }
}

async function readTable(pkg: OoxmlPackage, part: string, sheet: string): Promise<TableData | null> {
  const root = (await pkg.xml(part))?.documentElement
  if (!root) return null
  const ref = parseRange(root.getAttribute('ref') ?? '')
  if (!ref) return null
  const headerRows = Number(root.getAttribute('headerRowCount') ?? 1)
  const totalsRows = Number(root.getAttribute('totalsRowCount') ?? 0)
  const defs = elements(element(root, 'tableColumns') ?? root, 'tableColumn')
  return {
    part,
    ref,
    name: root.getAttribute('displayName') ?? root.getAttribute('name') ?? '',
    sheet,
    headerRow: ref.from.row,
    first: ref.from.row + headerRows,
    last: ref.to.row - totalsRows,
    ...(totalsRows ? { totalsRow: ref.to.row } : {}),
    firstCol: ref.from.col,
    lastCol: ref.to.col,
    columns: new Map(defs.map((d, i) => [(d.getAttribute('name') ?? '').toLowerCase(), ref.from.col + i])),
    columnFormulas: defs.map((d) => element(d, 'calculatedColumnFormula')?.textContent ?? undefined)
  }
}

function readCells(root: Element, strings: string[]): { cells: Map<string, CellData>; storedRows: number[] } {
  const cells = new Map<string, CellData>()
  const storedRows: number[] = []
  const shared = new Map<string, { formula: string; row: number; col: number }>()
  let rowNumber = 0
  for (const row of elements(element(root, 'sheetData') ?? root, 'row')) {
    rowNumber = Number(row.getAttribute('r') ?? rowNumber + 1)
    storedRows.push(rowNumber)
    let col = 0
    for (const c of elements(row, 'c')) {
      const address = parseCell(c.getAttribute('r') ?? '')
      col = address?.col ?? col + 1
      const type = c.getAttribute('t') ?? 'n'
      const v = element(c, 'v')?.textContent ?? null
      const f = element(c, 'f')
      let formula: string | null = f?.textContent || null
      if (f?.getAttribute('t') === 'shared') {
        const si = f.getAttribute('si') ?? ''
        if (formula) shared.set(si, { formula, row: rowNumber, col })
        else {
          const master = shared.get(si)
          if (master) formula = shiftFormula(master.formula, rowNumber - master.row, col - master.col)
        }
      }
      let value: CellData['value'] = null
      if (type === 's') value = v === null ? null : (strings[Number(v)] ?? '')
      else if (type === 'inlineStr') value = richText(element(c, 'is') ?? c)
      else if (type === 'str' || type === 'e' || type === 'd') value = v
      else if (type === 'b') value = v === null ? null : v === '1' || v === 'true'
      else value = v === null || v === '' ? null : Number(v)
      cells.set(cellRef(rowNumber, col), {
        row: rowNumber,
        col,
        value,
        formula,
        style: Number(c.getAttribute('s') ?? 0),
        ...(type === 'e' ? { error: true } : {})
      })
    }
  }
  return { cells, storedRows }
}

export async function readWorkbook(pkg: OoxmlPackage): Promise<WorkbookData> {
  if (pkg.kind !== 'xlsx') throw new DocumentError(`${pkg.name} is not an Excel workbook.`)
  const workbook = (await pkg.xml(WORKBOOK_PART))!.documentElement!
  const strings = await sharedStrings(pkg)
  const rels = await pkg.relationships(WORKBOOK_PART)
  const sheets: SheetData[] = []
  for (const sheet of elements(element(workbook, 'sheets') ?? workbook, 'sheet')) {
    const id = sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') || sheet.getAttribute('r:id')
    const rel = rels.find((r) => r.id === id)
    // Chart sheets and macro sheets have no cells to read.
    if (!rel || rel.type !== REL_TYPE.worksheet) continue
    const root = (await pkg.xml(rel.target))?.documentElement
    if (!root) continue
    const name = sheet.getAttribute('name') ?? ''
    const { cells, storedRows } = readCells(root, strings)
    const sheetRels = await pkg.relationships(rel.target)
    const tables: TableData[] = []
    let charts = 0
    for (const child of sheetRels) {
      if (child.type === REL_TYPE.table) {
        const table = await readTable(pkg, child.target, name)
        if (table) tables.push(table)
      } else if (child.type === REL_TYPE.drawing && !child.external) {
        charts += (await pkg.relationships(child.target)).filter((r) => r.type.endsWith('/chart') || r.type.endsWith('/chartEx')).length
      }
    }
    let maxRow = 0
    let maxCol = 0
    for (const cell of cells.values()) {
      if (cell.value === null && !cell.formula) continue
      maxRow = Math.max(maxRow, cell.row)
      maxCol = Math.max(maxCol, cell.col)
    }
    sheets.push({
      name,
      part: rel.target,
      hidden: (sheet.getAttribute('state') ?? 'visible') !== 'visible',
      cells,
      storedRows,
      maxRow,
      maxCol,
      tables,
      merged: elements(element(root, 'mergeCells') ?? root, 'mergeCell').flatMap((m) => parseRange(m.getAttribute('ref') ?? '') ?? []),
      charts
    })
  }
  const definedNames = elements(element(workbook, 'definedNames') ?? workbook, 'definedName')
    .map((d) => ({ name: d.getAttribute('name') ?? '', value: d.textContent ?? '' }))
    .filter((d) => !d.name.startsWith('_xlnm.'))
  const properties = element(workbook, 'workbookPr')
  return {
    pkg,
    sheets,
    definedNames,
    format: await formats(pkg),
    date1904: ['1', 'true'].includes(properties?.getAttribute('date1904') ?? '')
  }
}

export function findSheet(book: WorkbookData, name: string | undefined): SheetData {
  if (name === undefined || name === '') return book.sheets[0]
  const sheet = book.sheets.find((s) => s.name.toLowerCase() === name.toLowerCase())
  if (!sheet) throw new DocumentError(`There is no sheet "${name}". Sheets: ${book.sheets.map((s) => s.name).join(', ')}.`)
  return sheet
}

export function cellAt(sheet: SheetData, row: number, col: number): CellData | undefined {
  return sheet.cells.get(cellRef(row, col))
}

export function hasContent(cell: CellData | undefined): boolean {
  return !!cell && ((cell.value !== null && cell.value !== '') || !!cell.formula)
}

export function tableByName(book: WorkbookData, name: string): TableData | undefined {
  return book.sheets.flatMap((s) => s.tables).find((t) => t.name.toLowerCase() === name.toLowerCase())
}

/** Lower-cased table names to shapes, for translating structured references. */
export function tableShapes(book: WorkbookData): Map<string, TableShape> {
  return new Map(book.sheets.flatMap((s) => s.tables).map((t) => [t.name.toLowerCase(), t]))
}
