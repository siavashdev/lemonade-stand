// Calculating a workbook's formulas. The engine cannot evaluate Excel table
// references, so a scratch copy has them rewritten as ordinary ones first.
import { copyFile, rm, writeFile } from 'node:fs/promises'
import type { Element } from '@xmldom/xmldom'
import type { Engine, EngineCommand } from '../engine'
import { element, elements, NS, OoxmlPackage } from '../ooxml'
import { translateTableReferences } from './formulas'
import { readWorkbook, tableShapes, type CellData, type WorkbookData } from './model'

export type Computed = string | number | boolean | { error: string }

/** "Sheet!A1" keys to the values of formula cells, where they could be calculated. */
export type Values = Map<string, Computed>

export const cellKey = (sheet: string, ref: string): string => `${sheet.toLowerCase()}!${ref}`

export function hasTableReference(formula: string): boolean {
  return formula.replace(/"(?:[^"]|"")*"/g, '').includes('[') && /[A-Za-z_\\][A-Za-z0-9_.]*\[|\[@|\[\[#/.test(formula)
}

function toValue(text: unknown, type: unknown): Computed | undefined {
  if (text === undefined || text === null) return undefined
  const value = String(text)
  if (/^#(REF!|NAME\?|DIV\/0!|VALUE!|N\/A|NUM!|NULL!|SPILL!|CALC!)/.test(value)) return { error: value }
  if (type === 'Number') return Number.isFinite(Number(value)) ? Number(value) : value
  if (type === 'Boolean') return value.toUpperCase() === 'TRUE' || value === '1'
  return value
}

export async function evaluate(file: string, book: WorkbookData, engine: Engine): Promise<Values> {
  const tables = tableShapes(book)
  const rewrites: EngineCommand[] = []
  const unknown = new Set<string>()
  for (const sheet of book.sheets) {
    for (const [ref, cell] of sheet.cells) {
      if (!cell.formula || !hasTableReference(cell.formula)) continue
      const containing = sheet.tables.find(
        (t) => cell.row >= t.ref.from.row && cell.row <= t.ref.to.row && cell.col >= t.ref.from.col && cell.col <= t.ref.to.col
      )
      const formula = translateTableReferences(cell.formula, cell.row, tables, containing)
      if (formula === null) unknown.add(cellKey(sheet.name, ref))
      else rewrites.push({ command: 'set', path: `/${sheet.name}/${ref}`, props: { formula } })
    }
  }
  let source = file
  if (rewrites.length) {
    source = `${file}.scratch.xlsx`
    await copyFile(file, source)
  }
  try {
    if (rewrites.length) await engine.batch(source, rewrites)
    const values: Values = new Map()
    for (const node of await engine.query(source, 'cell[formula]')) {
      if (node.format.evaluated !== true) continue
      const [, sheet, ref] = /^\/(.*)\/([A-Z]+\d+)$/.exec(node.path) ?? []
      if (!sheet) continue
      const key = cellKey(sheet, ref)
      const value = toValue(node.format.computedValue, node.format.type ?? node.type)
      if (value !== undefined && !unknown.has(key)) values.set(key, value)
    }
    return values
  } finally {
    if (source !== file) await rm(source, { force: true })
  }
}

function setCached(c: Element, value: Computed | undefined): void {
  const doc = c.ownerDocument!
  const old = element(c, 'v')
  if (old) c.removeChild(old)
  const inline = element(c, 'is')
  if (inline) c.removeChild(inline)
  c.removeAttribute('t')
  if (value === undefined) return
  let text: string
  if (typeof value === 'number') text = String(value)
  else if (typeof value === 'boolean') {
    c.setAttribute('t', 'b')
    text = value ? '1' : '0'
  } else if (typeof value === 'string') {
    c.setAttribute('t', 'str')
    text = value
  } else {
    c.setAttribute('t', 'e')
    text = value.error
  }
  const v = doc.createElementNS(NS.s, c.prefix ? `${c.prefix}:v` : 'v')
  v.appendChild(doc.createTextNode(text))
  c.appendChild(v)
}

const sameCached = (cell: CellData, value: Computed): boolean =>
  typeof value === 'object' ? cell.error === true && cell.value === value.error : cell.value === value

/**
 * Store calculated results in the file, so viewers that do not recalculate show
 * current numbers, and clear any that could not be calculated. Excel recalculates
 * on opening either way.
 */
export async function writeCachedValues(file: string, values: Values): Promise<void> {
  const pkg = await OoxmlPackage.open(file)
  const book = await readWorkbook(pkg)
  for (const sheet of book.sheets) {
    const root = (await pkg.xml(sheet.part))!.documentElement!
    let changed = false
    for (const row of elements(element(root, 'sheetData') ?? root, 'row')) {
      for (const c of elements(row, 'c')) {
        const ref = c.getAttribute('r') ?? ''
        const cell = sheet.cells.get(ref)
        if (!cell?.formula) continue
        const value = values.get(cellKey(sheet.name, ref))
        if (value !== undefined ? sameCached(cell, value) : !hasTableReference(cell.formula) || cell.value === null) continue
        setCached(c, value)
        changed = true
      }
    }
    if (changed) pkg.changed(sheet.part)
  }
  const workbook = (await pkg.xml('xl/workbook.xml'))!.documentElement!
  let calc = element(workbook, 'calcPr')
  if (!calc) {
    calc = workbook.ownerDocument!.createElementNS(NS.s, workbook.prefix ? `${workbook.prefix}:calcPr` : 'calcPr')
    const after = elements(workbook).find((e) => ['oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr', 'fileRecoveryPr', 'webPublishing', 'extLst'].includes(e.localName!))
    workbook.insertBefore(calc, after ?? null)
  }
  if (calc.getAttribute('fullCalcOnLoad') !== '1') calc.setAttribute('fullCalcOnLoad', '1')
  pkg.changed('xl/workbook.xml')
  await writeFile(file, await pkg.toBuffer())
}
