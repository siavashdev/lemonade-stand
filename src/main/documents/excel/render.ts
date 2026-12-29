// What the model is shown of a workbook: an outline of the sheets, then pages of
// rows with values, formats and formulas.
import { cellRef, columnName, parseRange, rangeRef, type Range } from './formulas'
import { findSheet, hasContent, isDateFormat, type CellData, type SheetData, type WorkbookData } from './model'
import { DocumentError } from '../errors'

export const DEFAULT_PAGE_CHARS = 8_000

/** An Excel date serial as ISO text. */
export function serialToIso(serial: number, date1904: boolean): string {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  const iso = new Date(epoch + Math.round(serial * 86_400_000)).toISOString()
  return serial % 1 === 0 ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ')
}

export function displayValue(book: WorkbookData, value: CellData['value'], style: number): string {
  if (value === null) return ''
  if (typeof value === 'number') {
    const code = book.format(style)
    if (isDateFormat(code) && value >= 0 && value < 2_958_466) return serialToIso(value, book.date1904)
    return String(Number(value.toPrecision(15)))
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  // Quoted when it could be mistaken for a number.
  return /^\s*-?\d[\d.,]*%?\s*$/.test(value) ? `"${value}"` : value.replace(/\n/g, '⏎')
}

/** The currency sign of a number format, such as "$" in an accounting format. */
function currencyOf(code: string): string | undefined {
  const bare = code.replace(/\[\$([^\]-]*)[^\]]*\]/g, '$1').replace(/[_*]./g, '')
  return /[$€£¥₹₩₺₽]/.exec(bare)?.[0]
}

// Only what changes a value's meaning is shown: percentages as percentages, and
// currency named once per column below. Full format codes would crowd out the data.
function cellText(book: WorkbookData, cell: CellData): string {
  const code = book.format(cell.style)
  const percent = typeof cell.value === 'number' && code.includes('%') && !isDateFormat(code)
  const value = percent ? `${Number(((cell.value as number) * 100).toPrecision(12))}%` : displayValue(book, cell.value, cell.style)
  const formula = cell.formula ? ` (=${cell.formula})` : ''
  return `${columnName(cell.col)}=${value || (cell.formula ? '?' : '')}${formula}`
}

/** The row most likely to hold column headings. */
export function headerRow(sheet: SheetData): number | null {
  if (sheet.tables.length) return Math.min(...sheet.tables.map((t) => t.headerRow))
  const rows = new Map<number, CellData[]>()
  for (const cell of sheet.cells.values()) if (hasContent(cell)) rows.set(cell.row, [...(rows.get(cell.row) ?? []), cell])
  for (const row of [...rows.keys()].sort((a, b) => a - b)) {
    const cells = rows.get(row)!
    if (cells.length >= 2 && cells.every((c) => typeof c.value === 'string' && !c.formula) && rows.has(row + 1)) return row
  }
  return rows.size ? Math.min(...rows.keys()) : null
}

export function usedRange(sheet: SheetData): Range | null {
  const cells = [...sheet.cells.values()].filter(hasContent)
  if (!cells.length) return null
  return {
    from: { row: Math.min(...cells.map((c) => c.row)), col: Math.min(...cells.map((c) => c.col)) },
    to: { row: sheet.maxRow, col: sheet.maxCol }
  }
}

function rowCells(sheet: SheetData, row: number, fromCol: number, toCol: number): CellData[] {
  const out: CellData[] = []
  for (let col = fromCol; col <= toCol; col++) {
    const cell = sheet.cells.get(cellRef(row, col))
    if (hasContent(cell)) out.push(cell!)
  }
  return out
}

export function workbookOutline(book: WorkbookData): string {
  const lines = [`${book.pkg.name}: Excel workbook, ${book.sheets.length} sheet${book.sheets.length === 1 ? '' : 's'}.`]
  for (const sheet of book.sheets) {
    const used = usedRange(sheet)
    const formulas = [...sheet.cells.values()].filter((c) => c.formula).length
    const facts = [
      used ? `cells ${rangeRef(used)}` : 'empty',
      formulas ? `${formulas} formulas` : '',
      sheet.charts ? `${sheet.charts} chart${sheet.charts === 1 ? '' : 's'}` : '',
      sheet.hidden ? 'hidden' : ''
    ].filter(Boolean)
    lines.push(`Sheet "${sheet.name}": ${facts.join(', ')}`)
    const header = headerRow(sheet)
    if (used && header !== null) {
      const names = rowCells(sheet, header, used.from.col, used.to.col).map((c) => `${columnName(c.col)}=${displayValue(book, c.value, c.style)}`)
      if (names.length) lines.push(`  header row ${header}: ${names.join(' | ').slice(0, 400)}`)
    }
    for (const table of sheet.tables) lines.push(`  table ${table.name} at ${rangeRef(table.ref)}`)
  }
  if (book.definedNames.length) {
    lines.push(`Named ranges: ${book.definedNames.slice(0, 30).map((d) => `${d.name} = ${d.value}`).join('; ')}`)
  }
  return lines.join('\n')
}

export interface SheetReadOptions {
  sheet?: string
  range?: string
  find?: string
  maxChars?: number
}

export function sheetRead(book: WorkbookData, options: SheetReadOptions = {}): string {
  const max = options.maxChars ?? DEFAULT_PAGE_CHARS
  const sheet = findSheet(book, options.sheet)
  const used = usedRange(sheet)
  if (!used) return `Sheet "${sheet.name}" is empty.`
  let range = used
  if (options.range) {
    const parsed = parseRange(options.range.replace(/^.*!/, ''))
    if (!parsed) throw new DocumentError(`"${options.range}" is not a range like A1:F50.`)
    range = parsed
  }
  const needle = options.find?.toLowerCase()
  const out: string[] = []
  const currencies = new Map<string, Set<number>>()
  let size = 0
  let row = range.from.row
  for (; row <= Math.min(range.to.row, used.to.row); row++) {
    const cells = rowCells(sheet, row, range.from.col, range.to.col)
    if (!cells.length) continue
    const line = `${row}: ${cells.map((c) => cellText(book, c)).join(' | ')}`
    if (needle && !line.toLowerCase().includes(needle)) continue
    if (size + line.length > max && out.length) break
    out.push(line)
    size += line.length
    for (const cell of cells) {
      const sign = typeof cell.value === 'number' ? currencyOf(book.format(cell.style)) : undefined
      if (sign) currencies.set(sign, (currencies.get(sign) ?? new Set()).add(cell.col))
    }
  }
  if (!out.length) return needle ? `No row of "${sheet.name}" contains "${options.find}".` : `No cells in ${rangeRef(range)}.`
  const last = Math.min(range.to.row, used.to.row)
  const more =
    row <= last
      ? `(more: doc_read with sheet="${sheet.name}" and range="${cellRef(row, range.from.col)}:${cellRef(last, range.to.col)}")`
      : `(end of ${needle ? 'matches' : 'range'}; the sheet has rows ${used.from.row}-${used.to.row})`
  const formats = [...currencies].map(([sign, cols]) => `Columns ${[...cols].sort((a, b) => a - b).map(columnName).join(', ')} are ${sign} amounts.`)
  return [`Sheet "${sheet.name}", columns ${columnName(range.from.col)}-${columnName(range.to.col)}:`, ...formats, ...out, more].join('\n')
}
