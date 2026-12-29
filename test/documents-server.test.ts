import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { loadWorkbook } from '../src/main/documents/excel/edit'
import { OoxmlPackage } from '../src/main/documents/ooxml'
import { META_KEY, UNDO_TOOL, type DocumentsRequestMeta, type DocumentsResultMeta } from '../src/main/documents/protocol'
import { createDocumentsServer, Documents } from '../src/main/documents/server'
import { docx, engineMissing, p, r, tempDir, testEngine, textOf, xmlOf } from './helpers/office'

describe.skipIf(engineMissing)('documents server', () => {
  let root: ReturnType<typeof tempDir>
  let outside: ReturnType<typeof tempDir>
  let work: ReturnType<typeof tempDir>
  let client: Client

  beforeAll(async () => {
    root = tempDir()
    outside = tempDir()
    work = tempDir()
    const server = createDocumentsServer(new Documents(root.path, testEngine(work.path), work.path))
    client = new Client({ name: 'test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
  })

  afterAll(async () => {
    await client?.close()
    for (const dir of [root, outside, work]) dir?.remove()
  })

  async function call(name: string, args: Record<string, unknown>, meta: DocumentsRequestMeta = {}) {
    const result = await client.callTool({
      name,
      arguments: args,
      _meta: { [META_KEY]: { sessionId: 's1', chatName: 'Budget: Q3?', attachments: [], ...meta } }
    })
    const content = result.content as Array<{ type: string; text: string }>
    return {
      text: content[0]?.text ?? '',
      isError: result.isError === true,
      meta: (result._meta as Record<string, unknown> | undefined)?.[META_KEY] as DocumentsResultMeta | undefined
    }
  }

  const chatFolder = () => join(root.path, 'Budget Q3')

  it('creates a document in the chat folder, previews an edit, commits exactly it and undoes it', async () => {
    const created = await call('doc_create', { path: 'Report.docx', markdown: '# Report\n\nSales grew in March.\n' })
    expect(created.isError, created.text).toBe(false)
    const report = join(chatFolder(), 'output', 'Report.docx')
    expect(created.meta?.path).toBe(report)
    const original = readFileSync(report)

    const args = { path: 'Report.docx', operations: [{ op: 'replace', find: 'March', with: 'April' }] }
    const preview = await call('doc_edit', args, { mode: 'preview' })
    expect(preview.meta?.diff).toContain('April')
    expect(readFileSync(report).equals(original)).toBe(true)

    const committed = await call('doc_edit', args, { mode: 'commit', stagedId: preview.meta!.stagedId })
    expect(committed.isError, committed.text).toBe(false)
    expect(committed.meta?.path).toBe(report)
    expect(await textOf(readFileSync(report), 'accept')).toContain('Sales grew in April.')

    await call(UNDO_TOOL, { token: committed.meta!.undoToken })
    expect(readFileSync(report).equals(original)).toBe(true)
  })

  it('never changes an original: edits go to a copy, and an attachment outside the folder can be read', async () => {
    const source = join(outside.path, 'contract.docx')
    writeFileSync(source, await docx(p(r('The fee is 500 dollars.'))))
    const before = readFileSync(source)
    const refused = await call('doc_outline', { path: source })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('outside the folder')

    const edited = await call(
      'doc_edit',
      { path: 'contract.docx', operations: [{ op: 'replace', find: '500', with: '600' }], tracked_changes: false },
      { attachments: [source] }
    )
    expect(edited.isError, edited.text).toBe(false)
    expect(readFileSync(source).equals(before)).toBe(true)
    const copy = join(chatFolder(), 'output', 'contract.docx')
    expect(await textOf(readFileSync(copy), 'accept')).toContain('The fee is 600 dollars.')
    expect(await xmlOf(readFileSync(copy))).not.toContain('<w:ins ')

    // Asking again for the original continues from the copy, which is what reading shows.
    const reread = await call('doc_read', { path: source }, { attachments: [source] })
    expect(reread.text).toContain('already changed')
    expect(reread.text).toContain('600')
    const again = await call(
      'doc_edit',
      { path: source, operations: [{ op: 'replace', find: '600', with: '700' }] },
      { attachments: [source] }
    )
    expect(again.text).toContain('copy made earlier')
    expect(await textOf(readFileSync(copy), 'accept')).toContain('The fee is 700 dollars.')
  })

  it('will not commit when the file changed after the preview', async () => {
    mkdirSync(join(root.path, 'notes'), { recursive: true })
    const source = join(root.path, 'notes', 'memo.docx')
    writeFileSync(source, await docx(p(r('Draft one.'))))
    const args = { path: 'notes/memo.docx', operations: [{ op: 'replace', find: 'one', with: 'two' }] }
    const preview = await call('doc_edit', args, { mode: 'preview' })
    writeFileSync(source, await docx(p(r('Draft one, revised by hand.'))))
    const committed = await call('doc_edit', args, { mode: 'commit', stagedId: preview.meta!.stagedId })
    expect(committed.isError).toBe(true)
    expect(existsSync(join(chatFolder(), 'output', 'memo.docx'))).toBe(false)
  })

  it('edits a template into a document Word opens as one', async () => {
    const template = join(root.path, 'letter.dotx')
    const pkg = await OoxmlPackage.load(await docx(p(r('Dear customer,'))), 'x.docx')
    await pkg.setContentType('word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml')
    writeFileSync(template, await pkg.toBuffer())
    const edited = await call('doc_edit', { path: 'letter.dotx', operations: [{ op: 'replace', find: 'customer', with: 'Sam' }] })
    expect(edited.isError, edited.text).toBe(false)
    const types = await xmlOf(readFileSync(join(chatFolder(), 'output', 'letter.docx')), '[Content_Types].xml')
    expect(types).toContain('wordprocessingml.document.main+xml')
    expect(types).not.toContain('template.main+xml')
  })

  it('edits a workbook whose custom properties are only the engine\'s stamps, naming a new sheet either way', async () => {
    const file = join(root.path, 'stamped.xlsx')
    const engine = testEngine(work.path)
    await engine.create(file)
    await engine.batch(file, [{ command: 'set', path: '/Sheet1/A1', props: { value: '2' } }])
    expect((await OoxmlPackage.open(file)).has('docProps/custom.xml')).toBe(true)
    const edited = await call('sheet_edit', { path: 'stamped.xlsx', operations: [{ op: 'add_sheet', sheet: 'Summary' }] })
    expect(edited.isError, edited.text).toBe(false)
    const book = await loadWorkbook(join(chatFolder(), 'output', 'stamped.xlsx'))
    expect(book.sheets.map((s) => s.name)).toEqual(['Sheet1', 'Summary'])
  })

  it('builds a workbook from a CSV file and edits it with formulas recalculated', async () => {
    writeFileSync(join(root.path, 'sales.csv'), 'Region,Units,Price,Units\nNorth,10,2.5,=HYPERLINK("http://x")\nSouth,4,3,1\n')
    const created = await call('sheet_create', {
      path: 'sales.xlsx',
      sheets: [
        {
          name: 'Sales',
          data_file: 'sales.csv',
          columns: [{ header: 'Total', type: 'currency', formula: '=B2*C2' }],
          totals: ['Total']
        }
      ]
    })
    expect(created.isError, created.text).toBe(false)
    const file = join(chatFolder(), 'output', 'sales.xlsx')

    const edited = await call('sheet_edit', { path: 'sales.xlsx', operations: [{ op: 'append_rows', rows: [{ Region: 'East', Units: 2, Price: 5 }] }] })
    expect(edited.isError, edited.text).toBe(false)
    const book = await loadWorkbook(file)
    const sheet = book.sheets.find((s) => s.name === 'Sales')!
    const values = [...sheet.cells.entries()]
    const total = values.find(([, cell]) => typeof cell.formula === 'string' && cell.formula.toUpperCase().startsWith('SUM'))!
    expect(Number(total[1].value)).toBe(47)
    // Values from a file stay text, and a repeated heading keeps its own column.
    expect(sheet.cells.get('D2')).toMatchObject({ value: '=HYPERLINK("http://x")' })
    expect(sheet.cells.get('D2')?.formula).toBeFalsy()
    expect(sheet.cells.get('D3')?.value).toBe(1)

    const checked = await call('doc_check', { path: 'sales.xlsx' })
    expect(checked.text).toContain('No problems found.')
  })
})
