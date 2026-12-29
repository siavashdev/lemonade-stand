// Opt-in: run every .docx and .xlsx in a folder through the tools, with all their
// safety checks, to see how they cope with files this app did not make.
//   OFFICE_SAMPLES=~/samples npx vitest run test/documents-samples --disableConsoleIntercept
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadWorkbook } from '../src/main/documents/excel/edit'
import { OoxmlPackage } from '../src/main/documents/ooxml'
import { META_KEY, type DocumentsResultMeta } from '../src/main/documents/protocol'
import { Documents } from '../src/main/documents/server'
import { readWord } from '../src/main/documents/word/model'
import { engineMissing, tempDir, testEngine } from './helpers/office'

const samples = process.env.OFFICE_SAMPLES

describe.skipIf(!samples || engineMissing)('sample documents', () => {
  const files = samples ? readdirSync(samples).filter((f) => /\.(docx|xlsx)$/i.test(f)) : []
  let root: ReturnType<typeof tempDir>
  let work: ReturnType<typeof tempDir>
  let documents: Documents

  beforeAll(() => {
    root = tempDir()
    work = tempDir()
    documents = new Documents(root.path, testEngine(work.path), work.path)
    for (const file of files) copyFileSync(join(samples!, file), join(root.path, file))
  })

  afterAll(() => {
    root?.remove()
    work?.remove()
  })

  async function call(name: string, args: Record<string, unknown>) {
    const result = await documents.call(name, args, { [META_KEY]: { sessionId: 's', chatName: 'Samples' } })
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
    return { text, isError: result.isError === true, meta: result._meta?.[META_KEY] as DocumentsResultMeta | undefined }
  }

  async function wordOperations(file: string): Promise<unknown[]> {
    const model = await readWord(await OoxmlPackage.open(join(root.path, file)))
    const target = model.paragraphs.findIndex((p) => !p.style?.toLowerCase().startsWith('toc') && /\b[A-Za-z]{5,}\b.*\s/.test(p.text))
    const word = /\b[A-Za-z]{5,}\b/.exec(model.paragraphs[target].text)![0]
    return [
      { op: 'replace', paragraph: target + 1, find: word, with: word.toUpperCase() },
      { op: 'comment', paragraph: target + 1, text: 'Reviewed.' },
      { op: 'insert', after: target + 1, text: 'An added paragraph.\n\n- First\n- Second' }
    ]
  }

  async function excelOperations(file: string): Promise<unknown[]> {
    const book = await loadWorkbook(join(root.path, file))
    const sheet = book.sheets.find((s) => s.tables.length) ?? book.sheets.find((s) => s.cells.size)!
    const table = sheet.tables[0]
    if (table) return [{ op: 'append_rows', sheet: sheet.name, table: table.name, rows: [['Test row']] }]
    return [{ op: 'set_cells', sheet: sheet.name, cells: { ZZ1: 'Note' } }]
  }

  it.each(files)('%s', async (file) => {
    const started = Date.now()
    const outline = await call('doc_outline', { path: file })
    expect(outline.isError, outline.text).toBe(false)
    const read = await call('doc_read', { path: file })
    expect(read.isError, read.text).toBe(false)
    const readMs = Date.now() - started

    const word = file.toLowerCase().endsWith('.docx')
    const operations = word ? await wordOperations(file) : await excelOperations(file)
    const edited = await call(word ? 'doc_edit' : 'sheet_edit', { path: file, operations })
    const editMs = Date.now() - started - readMs
    const output = edited.meta ? statSync(edited.meta.path).size : 0
    console.log(
      `\n=== ${file}: outline ${outline.text.length} chars, read ${read.text.length} chars, ${readMs} ms read, ${editMs} ms edit, ` +
        `${statSync(join(root.path, file)).size} -> ${output} bytes\n${edited.text.slice(0, 1500)}`
    )
    expect(edited.isError, edited.text).toBe(false)
    const checked = await call('doc_check', { path: edited.meta!.path })
    console.log(checked.text.slice(0, 600))
    expect(checked.isError, checked.text).toBe(false)
  }, 180_000)
})
