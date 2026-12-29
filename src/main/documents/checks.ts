// Checks run by the server on what it is about to save, using its own readers, so
// an engine or editor mistake is caught before it reaches your folder.
import type { Element } from '@xmldom/xmldom'
import type { Engine } from './engine'
import { cellRef, parseRange } from './excel/formulas'
import { cellKey, type Values } from './excel/evaluate'
import { hasContent, type CellData, type SheetData, type WorkbookData } from './excel/model'
import type { SheetEditResult } from './excel/edit'
import type { OoxmlPackage } from './ooxml'
import { CUSTOM_PROPERTIES, onlyStamps } from './stamps'
import { resolvedText } from './word/check'
import { ownRevision } from './word/edit'

/** Schema errors the file has that the one it came from did not. */
export async function newSchemaErrors(engine: Engine, before: string | null, after: string): Promise<string[]> {
  const found = await engine.validate(after)
  if (!found.length) return []
  const known = before ? await engine.validate(before) : []
  // Element paths move when content is added, so compare without them.
  const key = (e: string): string => e.replace(/\/\S+/g, '')
  const counts = new Map<string, number>()
  for (const e of known) counts.set(key(e), (counts.get(key(e)) ?? 0) + 1)
  return found.filter((e) => {
    const left = counts.get(key(e)) ?? 0
    counts.set(key(e), left - 1)
    return left <= 0
  })
}

/** Parts that disappeared, and pictures that changed. Excel rebuilds its own calculation chain. */
export async function lostParts(before: OoxmlPackage, after: OoxmlPackage): Promise<string[]> {
  const problems: string[] = []
  for (const part of before.names()) {
    if (part === 'xl/calcChain.xml') continue
    if (!after.has(part)) {
      // Cleaning the engine's stamps removes a properties part that held nothing else.
      if (part === CUSTOM_PROPERTIES && (await onlyStamps(before))) continue
      problems.push(`part ${part} was lost`)
      continue
    }
    if (/\/(media|embeddings)\//.test(part) && !(await before.bytes(part))!.equals((await after.bytes(part))!)) {
      problems.push(`${part} changed`)
    }
  }
  return problems
}

/** For a tracked edit: rejecting only our changes must give back the original. */
export function lostText(before: Element, after: Element, revisions: ReadonlySet<string>): string[] {
  const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((t, i) => t === b[i])
  if (!same(resolvedText(before, 'accept'), resolvedText(after, 'reject', ownRevision(revisions)))) {
    return ['rejecting the tracked changes does not give back the original text']
  }
  if (!same(resolvedText(before, 'reject'), resolvedText(after, 'reject'))) {
    return ['earlier tracked changes were altered']
  }
  return []
}

function mapRow(shifts: SheetEditResult['shifts'], sheet: string, row: number): number {
  return shifts.reduce((r, s) => (s.sheet.toLowerCase() === sheet.toLowerCase() && r >= s.at ? r + s.count : r), row)
}

/** Cells nobody asked to change must keep their value or formula, and their format. */
export function changedCells(
  before: WorkbookData,
  after: WorkbookData,
  edit: Pick<SheetEditResult, 'touched' | 'shifts' | 'reformatted'>
): string[] {
  const problems: string[] = []
  for (const sheet of before.sheets) {
    const now = after.sheets.find((s) => s.name === sheet.name)
    if (!now) {
      problems.push(`sheet "${sheet.name}" was lost`)
      continue
    }
    const touched = edit.touched.get(sheet.name.toLowerCase())
    const reformatted = edit.reformatted.filter((r) => r.sheet.toLowerCase() === sheet.name.toLowerCase()).map((r) => r.range)
    for (const cell of sheet.cells.values()) {
      if (!hasContent(cell)) continue
      const row = mapRow(edit.shifts, sheet.name, cell.row)
      const ref = cellRef(row, cell.col)
      if (touched?.has(ref)) continue
      const current = now.cells.get(ref)
      const meant = reformatted.some((r) => row >= r.from.row && row <= r.to.row && cell.col >= r.from.col && cell.col <= r.to.col)
      if (cell.formula) {
        if (!current?.formula) problems.push(`${sheet.name}!${ref} lost its formula`)
      } else if (current?.value !== cell.value) {
        problems.push(`${sheet.name}!${ref} changed from ${String(cell.value)} to ${String(current?.value ?? 'nothing')}`)
      } else if (!meant && after.format(current.style) !== before.format(cell.style)) {
        problems.push(`${sheet.name}!${ref} lost its number format`)
      }
    }
    for (const table of sheet.tables) {
      if (!now.tables.some((t) => t.name === table.name)) problems.push(`table ${table.name} was lost`)
    }
    if (now.merged.length < sheet.merged.length) problems.push(`merged cells on "${sheet.name}" were lost`)
    if (now.charts < sheet.charts) problems.push(`charts on "${sheet.name}" were lost`)
  }
  for (const name of before.definedNames) {
    if (!after.definedNames.some((n) => n.name === name.name)) problems.push(`named range ${name.name} was lost`)
  }
  return problems.slice(0, 20)
}

/** Formulas that now show an error and did not before. */
export function formulaErrors(
  before: WorkbookData | null,
  after: WorkbookData,
  values: Values,
  shifts: SheetEditResult['shifts'] = []
): string[] {
  const out: string[] = []
  for (const sheet of after.sheets) {
    const old = before?.sheets.find((s) => s.name === sheet.name)
    const hadError = new Set(
      [...(old?.cells.values() ?? [])].filter((c) => c.error).map((c) => cellRef(mapRow(shifts, sheet.name, c.row), c.col))
    )
    for (const [ref, cell] of sheet.cells) {
      if (!cell.formula || hadError.has(ref)) continue
      const value = values.get(cellKey(sheet.name, ref))
      const error = typeof value === 'object' ? value.error : cell.error ? String(cell.value) : null
      if (error) out.push(`${sheet.name}!${ref} (=${cell.formula}) shows ${error}`)
    }
  }
  return out.slice(0, 10)
}

/** Sums in a column that stop short of numbers sitting between them and the total. */
export function shortTotals(sheet: SheetData): string[] {
  const out: string[] = []
  for (const cell of sheet.cells.values()) {
    const sum = /^SUM\((\$?[A-Z]+\$?\d+:\$?[A-Z]+\$?\d+)\)$/i.exec(cell.formula ?? '')
    const range = sum && parseRange(sum[1])
    if (!range || range.from.col !== cell.col || range.to.col !== cell.col || range.to.row >= cell.row) continue
    const missed: string[] = []
    for (let row = range.to.row + 1; row < cell.row; row++) {
      const between: CellData | undefined = sheet.cells.get(cellRef(row, cell.col))
      if (between && !between.formula && typeof between.value === 'number') missed.push(cellRef(row, cell.col))
    }
    if (missed.length) out.push(`${sheet.name}!${cellRef(cell.row, cell.col)} adds ${sum![1]} but not ${missed.join(', ')}`)
  }
  return out
}

/** Text that was probably meant to be filled in. */
export function placeholders(texts: Iterable<string>): string[] {
  const found = new Set<string>()
  for (const text of texts) {
    for (const match of text.match(/\{\{[^}]*\}\}|\[(?:TBD|TODO|INSERT[^\]]*|YOUR [^\]]*)\]|\bTODO\b|lorem ipsum/gi) ?? []) found.add(match)
  }
  return found.size ? [`unfilled placeholders: ${[...found].slice(0, 5).join(', ')}`] : []
}

/**
 * Formula cells whose value the edit changed. `originally` is the unedited file
 * calculated now, so values that move on their own (TODAY) are not counted.
 */
export function recalculated(
  before: WorkbookData,
  after: WorkbookData,
  values: Values,
  shifts: SheetEditResult['shifts'],
  originally?: Values
): string[] {
  const out: string[] = []
  const matches = (a: unknown, b: unknown): boolean =>
    typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 1e-9 : a === b
  for (const sheet of before.sheets) {
    for (const cell of sheet.cells.values()) {
      if (!cell.formula || cell.value === null) continue
      const ref = cellRef(mapRow(shifts, sheet.name, cell.row), cell.col)
      const value = values.get(cellKey(sheet.name, ref))
      if (value === undefined || typeof value === 'object') continue
      if (matches(value, cell.value) || matches(value, originally?.get(cellKey(sheet.name, cellRef(cell.row, cell.col))))) continue
      const current = after.sheets.find((s) => s.name === sheet.name)?.cells.get(ref)
      if (current?.formula) out.push(`${sheet.name}!${ref}: ${String(cell.value)} → ${String(value)}`)
    }
  }
  return out.slice(0, 30)
}
