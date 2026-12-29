import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { changedCells } from '../src/main/documents/checks'
import { editWorkbook, loadWorkbook, type SheetOperation } from '../src/main/documents/excel/edit'
import { cellKey, evaluate, writeCachedValues } from '../src/main/documents/excel/evaluate'
import { extendRanges, shiftFormula, translateTableReferences, type TableShape } from '../src/main/documents/excel/formulas'
import { sheetRead, workbookOutline } from '../src/main/documents/excel/render'
import type { Engine, EngineCommand } from '../src/main/documents/engine'
import { descendants, OoxmlPackage } from '../src/main/documents/ooxml'
import { engineMissing, tempDir, testEngine } from './helpers/office'
import { join } from 'node:path'

const tables = new Map<string, TableShape>([
  ['budget', { name: 'Budget', sheet: 'Cost center budget', headerRow: 3, first: 4, last: 12, firstCol: 1, lastCol: 3,
    columns: new Map([['cost center', 1], ['amount', 2], ['plan #', 3]]) }]
])

describe('formula references', () => {
  it('moves relative references but not fixed ones, names or strings', () => {
    expect(shiftFormula('B3*$C$1+LOG10(A$2)&"A1"+Data!D4', 2)).toBe('B5*$C$1+LOG10(A$2)&"A1"+Data!D6')
  })

  it('grows only ranges that ended on the old last row of the block', () => {
    const block = { sheet: 'Summary', target: 'Budget', headerRow: 2, oldLast: 5, newLast: 7, firstCol: 1, lastCol: 4 }
    expect(extendRanges('SUM(Budget!D3:D5)+SUM(D3:D5)+SUM(Budget!D3:D4)+Budget!D5', block)).toBe(
      'SUM(Budget!D3:D7)+SUM(D3:D5)+SUM(Budget!D3:D4)+Budget!D5'
    )
  })

  it('leaves across-row and running totals alone, and reads sheet names in any language', () => {
    const block = { sheet: 'Données', target: 'Données', headerRow: 1, oldLast: 4, newLast: 5, firstCol: 1, lastCol: 4, ownRow: 4 }
    expect(extendRanges('SUM(B4:C4)+SUM($B$2:B4)+B4/SUM(B$2:B$4)', block)).toBe('SUM(B4:C4)+SUM($B$2:B4)+B4/SUM(B$2:B$5)')
    const elsewhere = { sheet: 'Summary', target: 'Sales', headerRow: 1, oldLast: 4, newLast: 5, firstCol: 1, lastCol: 4 }
    expect(extendRanges('SUM(Café!B2:B4)+SUM(Sales!B2:B4)', elsewhere)).toBe('SUM(Café!B2:B4)+SUM(Sales!B2:B5)')
  })

  it('translates table references, and gives up on forms it does not know', () => {
    expect(translateTableReferences('Budget[[#This Row],[Amount]]*2', 5, tables)).toBe("'Cost center budget'!B5*2")
    expect(translateTableReferences('SUM(Budget[Amount])+COUNTA(Budget[])', 20, tables)).toBe(
      "SUM('Cost center budget'!B4:B12)+COUNTA('Cost center budget'!A4:C12)"
    )
    expect(translateTableReferences("[@Amount]+Budget[[#Headers],[Plan '#]]", 4, tables, tables.get('budget'))).toBe(
      "'Cost center budget'!B4+'Cost center budget'!C3"
    )
    expect(translateTableReferences('Budget[[#Totals],[Amount]]', 4, tables)).toBeNull()
    expect(translateTableReferences('[1]Other!A1', 4, tables)).toBeNull()
  })
})

describe.skipIf(engineMissing)('editing workbooks', () => {
  let dir: ReturnType<typeof tempDir>
  let engine: Engine
  beforeAll(() => {
    dir = tempDir()
    engine = testEngine(dir.path)
  })
  afterAll(() => dir.remove())

  const set = (path: string, value: string, props: Record<string, string> = {}): EngineCommand => ({
    command: 'set',
    path,
    props: value.startsWith('=') ? { formula: value.slice(1), ...props } : { value, ...props }
  })

  /** A budget with a totals row below it, and a summary sheet that reads the total. */
  async function budget(name: string): Promise<string> {
    const file = join(dir.path, name)
    await engine.create(file)
    const rows = [['Item', 'Qty', 'Unit cost', 'Total'], ['Lemons', '300', '0.4'], ['Sugar', '40', '1.5'], ['Cups', '500', '0.08']]
    const commands: EngineCommand[] = [{ command: 'set', path: '/Sheet1', props: { name: 'Budget' } }]
    rows.forEach((row, i) => row.forEach((value, c) => commands.push(set(`/Budget/${'ABCD'[c]}${i + 1}`, value))))
    for (const r of [2, 3, 4]) commands.push(set(`/Budget/D${r}`, `=B${r}*C${r}`, { numberformat: '$#,##0.00' }))
    commands.push(set('/Budget/A5', 'Total'), set('/Budget/D5', '=SUM(D2:D4)'), { command: 'add', parent: '/', type: 'sheet', props: { name: 'Summary' } })
    commands.push(set('/Summary/A1', '=Budget!D5'))
    await engine.batch(file, commands)
    return file
  }

  async function apply(file: string, operations: SheetOperation[]) {
    const result = await editWorkbook(file, engine, operations)
    const values = await evaluate(file, await loadWorkbook(file), engine)
    await writeCachedValues(file, values)
    expect(await engine.validate(file)).toEqual([])
    return { result, values, book: await loadWorkbook(file) }
  }

  const value = (book: Awaited<ReturnType<typeof loadWorkbook>>, sheet: string, ref: string) =>
    book.sheets.find((s) => s.name === sheet)!.cells.get(ref)

  it('appends rows above the totals, copying formulas and growing the sum', async () => {
    const file = await budget('append.xlsx')
    const { book, result } = await apply(file, [{ op: 'append_rows', sheet: 'Budget', rows: [{ Item: 'Ice', Qty: 10, 'Unit cost': 3 }] }])
    expect(value(book, 'Budget', 'A5')?.value).toBe('Ice')
    expect(value(book, 'Budget', 'D5')).toMatchObject({ formula: 'B5*C5', value: 30 })
    expect(value(book, 'Budget', 'A6')?.value).toBe('Total')
    expect(value(book, 'Budget', 'D6')).toMatchObject({ formula: 'SUM(D2:D5)', value: 250 })
    expect(value(book, 'Summary', 'A1')).toMatchObject({ formula: 'Budget!D6', value: 250 })
    expect(book.format(value(book, 'Budget', 'D5')!.style)).toBe('$#,##0.00')
    expect(result.diff).toContain('~ Budget!D6: =SUM(D2:D4) → =SUM(D2:D5)')
  })

  it('adds rows below rows that total across, and keeps running totals', async () => {
    const file = join(dir.path, 'across.xlsx')
    await engine.create(file)
    const commands: EngineCommand[] = [set('/Sheet1/A1', 'Name'), set('/Sheet1/B1', 'Q1'), set('/Sheet1/C1', 'Q2'), set('/Sheet1/D1', 'Year'), set('/Sheet1/E1', 'So far')]
    for (const [r, name, q1, q2] of [[2, 'Ann', '1', '2'], [3, 'Bo', '3', '4']] as const) {
      commands.push(set(`/Sheet1/A${r}`, name), set(`/Sheet1/B${r}`, q1), set(`/Sheet1/C${r}`, q2))
      commands.push(set(`/Sheet1/D${r}`, `=SUM(B${r}:C${r})`), set(`/Sheet1/E${r}`, `=SUM($D$2:D${r})`))
    }
    commands.push(set('/Sheet1/A4', 'Total'), set('/Sheet1/D4', '=SUM(D2:D3)'))
    await engine.batch(file, commands)

    const { book } = await apply(file, [{ op: 'append_rows', rows: [['Cy', 5, 6]] }])
    expect(value(book, 'Sheet1', 'A4')?.value).toBe('Cy')
    expect(value(book, 'Sheet1', 'D4')).toMatchObject({ formula: 'SUM(B4:C4)', value: 11 })
    expect(value(book, 'Sheet1', 'E3')).toMatchObject({ formula: 'SUM($D$2:D3)', value: 10 })
    expect(value(book, 'Sheet1', 'D3')?.formula).toBe('SUM(B3:C3)')
    expect(value(book, 'Sheet1', 'D5')).toMatchObject({ formula: 'SUM(D2:D4)', value: 21 })
  })

  it('writes to the sheet a cell address names, and records reformatting and grouped numbers as meant', async () => {
    const file = join(dir.path, 'sheets.xlsx')
    await engine.create(file)
    await engine.batch(file, [set('/Sheet1/A1', '1200'), { command: 'add', parent: '/', type: 'sheet', props: { name: 'Notes' } }, set('/Notes/A1', 'x')])
    const before = await loadWorkbook(file)
    const { book, result } = await apply(file, [
      { op: 'set_cells', cells: { 'Notes!B2': '1,500' } },
      { op: 'format', range: 'Sheet1!A1', format: '$#,##0' }
    ])
    expect(value(book, 'Notes', 'B2')?.value).toBe(1500)
    expect(value(book, 'Sheet1', 'B2')).toBeUndefined()
    expect(changedCells(before, book, result)).toEqual([])
    await expect(editWorkbook(file, engine, [{ op: 'set_cells', sheet: 'Sheet1', cells: { 'Notes!A1': 2 } }])).rejects.toThrow(/"Notes"/)
  })

  it('fills a table, extending it and calculating its structured formulas', async () => {
    const file = join(dir.path, 'table.xlsx')
    await engine.create(file)
    const commands: EngineCommand[] = [set('/Sheet1/A1', 'Item'), set('/Sheet1/B1', 'Cost'), set('/Sheet1/C1', 'With tax')]
    for (const [r, item, cost] of [[2, 'Lemons', '10'], [3, 'Sugar', '20']] as const) {
      commands.push(set(`/Sheet1/A${r}`, item), set(`/Sheet1/B${r}`, cost), set(`/Sheet1/C${r}`, '=Costs[[#This Row],[Cost]]*2'))
    }
    commands.push({ command: 'add', parent: '/Sheet1', type: 'table', props: { ref: 'A1:C3', name: 'Costs' } }, set('/Sheet1/A8', 'A note'))
    await engine.batch(file, commands)

    const { book, values } = await apply(file, [{ op: 'append_rows', rows: [['Ice', 5]] }])
    expect(book.sheets[0].tables[0].ref.to.row).toBe(4)
    expect(value(book, 'Sheet1', 'C4')).toMatchObject({ formula: 'Costs[[#This Row],[Cost]]*2', value: 10 })
    expect(values.get(cellKey('Sheet1', 'C2'))).toBe(20)
    expect(value(book, 'Sheet1', 'A9')?.value).toBe('A note')

    // Changing an input updates the stored result of the table formula that uses it.
    const after = await apply(file, [{ op: 'set_cells', cells: { B2: 100 } }])
    expect(value(after.book, 'Sheet1', 'C2')?.value).toBe(200)
  })

  it('fills a new table row from the column formula Excel stores, moved to that row', async () => {
    const file = join(dir.path, 'column.xlsx')
    await engine.create(file)
    await engine.batch(file, [
      set('/Sheet1/A1', 'Cost'), set('/Sheet1/B1', 'Double'), set('/Sheet1/A2', '1'), set('/Sheet1/B2', '=A2*2'), set('/Sheet1/A3', '2'), set('/Sheet1/B3', '4'),
      { command: 'add', parent: '/Sheet1', type: 'table', props: { ref: 'A1:B3', name: 'Costs' } }
    ])
    const pkg = await OoxmlPackage.open(file)
    const part = pkg.names().find((n) => n.startsWith('xl/tables/'))!
    const column = descendants((await pkg.xml(part))!, 'tableColumn')[1]
    const formula = column.ownerDocument!.createElementNS(column.namespaceURI, 'calculatedColumnFormula')
    formula.appendChild(column.ownerDocument!.createTextNode('A2*2'))
    column.appendChild(formula)
    pkg.changed(part)
    writeFileSync(file, await pkg.toBuffer())

    const { book } = await apply(file, [{ op: 'append_rows', rows: [{ Cost: 5 }] }])
    expect(value(book, 'Sheet1', 'B4')).toMatchObject({ formula: 'A4*2', value: 10 })
  })

  it('keeps text columns as text and refuses writes into merged cells', async () => {
    const file = join(dir.path, 'text.xlsx')
    await engine.create(file)
    await engine.batch(file, [
      set('/Sheet1/A1', 'Code'), set('/Sheet1/B1', 'Name'), set('/Sheet1/A2', '007', { type: 'string' }),
      { command: 'set', path: '/Sheet1/C1:D1', props: { merge: 'true' } }
    ])
    const { book } = await apply(file, [{ op: 'set_cells', cells: { A3: '12', B3: '12' } }])
    expect(value(book, 'Sheet1', 'A3')?.value).toBe('12')
    expect(value(book, 'Sheet1', 'B3')?.value).toBe(12)
    await expect(editWorkbook(file, engine, [{ op: 'set_cells', cells: { D1: 'x' } }])).rejects.toThrow(/merged/)
  })

  it('adds a column to a table, formats, adds a sheet and a chart', async () => {
    const file = join(dir.path, 'more.xlsx')
    await engine.create(file)
    await engine.batch(file, [
      set('/Sheet1/A1', 'Item'), set('/Sheet1/B1', 'Cost'), set('/Sheet1/A2', 'Lemons'), set('/Sheet1/B2', '10'),
      { command: 'add', parent: '/Sheet1', type: 'table', props: { ref: 'A1:B2', name: 'Costs' } }
    ])
    const { book } = await apply(file, [
      { op: 'add_column', header: 'Double', formula: '=B2*2', format: '$#,##0' },
      { op: 'format', range: 'B2:B2', format: '$#,##0.00', bold: true },
      { op: 'add_sheet', name: 'Notes' },
      { op: 'add_chart', data: 'A1:B2', title: 'Costs' }
    ])
    const sheet = book.sheets[0]
    expect(sheet.tables[0].columns.get('double')).toBe(3)
    expect(value(book, 'Sheet1', 'C2')).toMatchObject({ formula: 'B2*2', value: 20 })
    expect(sheet.charts).toBe(1)
    expect(book.sheets.map((s) => s.name)).toEqual(['Sheet1', 'Notes'])
    expect(workbookOutline(book)).toContain('header row 1: A=Item | B=Cost | C=Double')
    expect(sheetRead(book, { sheet: 'Sheet1' })).toContain('Columns B, C are $ amounts.\n1: A=Item | B=Cost | C=Double\n2: A=Lemons | B=10 | C=20 (=B2*2)')
    const pkg = await OoxmlPackage.load(readFileSync(file), 'more.xlsx')
    expect(pkg.names().some((n) => /charts\/chart\d*\.xml$/.test(n))).toBe(true)
  })
})
