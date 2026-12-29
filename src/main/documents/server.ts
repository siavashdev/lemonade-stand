// The Documents tools, served over MCP. Every write is built in a staging folder and
// checked before it is saved into the chat's folder; the app can preview it first,
// then commit exactly those bytes, and undo it.
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { isSecretPath } from '../mcp/secret-paths'
import { changedCells, formulaErrors, lostParts, lostText, newSchemaErrors, placeholders, recalculated, shortTotals } from './checks'
import type { Engine } from './engine'
import { DocumentError } from './errors'
import { createWorkbook, parseDataFile, type ColumnSpec, type SheetSpec } from './excel/create'
import { editWorkbook, loadWorkbook, type SheetOperation } from './excel/edit'
import { cellKey, evaluate, writeCachedValues } from './excel/evaluate'
import { readWorkbook } from './excel/model'
import { sheetRead, workbookOutline } from './excel/render'
import { element, kindOf, OoxmlPackage } from './ooxml'
import { removeEngineStamps } from './stamps'
import { pictureSources } from './word/blocks'
import { createWord, DOCUMENT_TYPE } from './word/create'
import { editWord, type WordOperation } from './word/edit'
import { allParagraphs, countRevisions, DOCUMENT_PART, readParagraph, readWord } from './word/model'
import { wordOutline, wordRead } from './word/render'
import { META_KEY, UNDO_TOOL, WRITE_TOOLS, type DocumentsRequestMeta, type DocumentsResultMeta } from './protocol'
import { fileHash, hashOf, Workspace, type ChatContext, type Target, type Written } from './workspace'

const MAX_SOURCE_BYTES = 10 * 1024 * 1024
const MAX_PICTURE_BYTES = 20 * 1024 * 1024
const MAX_STAGED = 20

const string = (description?: string) => ({ type: 'string', ...(description ? { description } : {}) })
const integer = (description?: string) => ({ type: 'integer', ...(description ? { description } : {}) })
const boolean = (description?: string) => ({ type: 'boolean', ...(description ? { description } : {}) })
const object = (properties: Record<string, object>, required: string[] = []) => ({ type: 'object' as const, properties, required })
const list = (items: unknown, description?: string) => ({ type: 'array', items, ...(description ? { description } : {}) })

export const TOOLS: Tool[] = [
  {
    name: 'doc_outline',
    description: 'Overview of a Word or Excel file: headings, tables and comments, or sheets, header rows and tables. Start here.',
    inputSchema: object({ path: string() }, ['path']),
    annotations: { readOnlyHint: true }
  },
  {
    name: 'doc_read',
    description:
      'Read a Word file as numbered paragraphs (P1, P2…) and tables, or an Excel sheet as rows with values and formulas. Long files come in pages.',
    inputSchema: object(
      {
        path: string(),
        start: integer('Word: paragraph to start at'),
        table: integer('Word: read one table'),
        row: integer('Word: first row of that table'),
        sheet: string('Excel: sheet name'),
        range: string('Excel: cells such as A1:F50'),
        find: string('Only paragraphs or rows containing this')
      },
      ['path']
    ),
    annotations: { readOnlyHint: true }
  },
  {
    name: 'doc_create',
    description: 'Create a Word document from Markdown (headings, lists, tables, bold, links, local images).',
    inputSchema: object(
      {
        path: string('File name, such as report.docx'),
        markdown: string(),
        markdown_file: string('A Markdown file to use instead of markdown'),
        template: string('A .docx or .dotx whose styles, header and footer to use')
      },
      ['path']
    )
  },
  {
    name: 'doc_edit',
    description: 'Change a Word document, saved as a copy with tracked changes. Paragraph numbers come from doc_read.',
    inputSchema: object(
      {
        path: string(),
        operations: list(
          object(
            {
              op: { type: 'string', enum: ['replace', 'insert', 'delete', 'set_style', 'comment', 'add_row', 'delete_row', 'set_cell'], description: 'delete removes the text in find, or the whole paragraph without it' },
              find: string('Text to replace, delete, style or comment on'),
              with: string('replace: the new text'),
              all: boolean('replace: every occurrence'),
              paragraph: integer(),
              text: string('insert: Markdown. comment or set_cell: the text'),
              after: integer('insert: after this paragraph (0 = start)'),
              before: integer(),
              after_table: integer(),
              style: string('set_style: such as Heading 2'),
              table: integer(),
              row: integer(),
              column: integer(),
              cells: list(string(), 'add_row'),
              after_row: integer()
            },
            ['op']
          )
        ),
        tracked_changes: boolean('Default true. False only when the user asks to update in place.')
      },
      ['path', 'operations']
    )
  },
  {
    name: 'sheet_create',
    description: 'Create an Excel workbook with rows, formulas, totals, formats and charts. Prefer formulas to computed numbers.',
    inputSchema: object(
      {
        path: string('File name, such as budget.xlsx'),
        sheets: list(
          object(
            {
              name: string(),
              columns: list(
                object(
                  {
                    header: string(),
                    type: { type: 'string', enum: ['text', 'number', 'currency', 'percent', 'date'] },
                    format: string('Number format, such as #,##0'),
                    formula: string('For every row, written for row 2, such as =B2*C2')
                  },
                  ['header']
                )
              ),
              rows: list({}, 'Lists of values, or objects keyed by header. Percent as 0.12 or "12%".'),
              data_file: string('A CSV or JSON file to take rows from. Its columns come first, then your others'),
              totals: list(string(), 'Headers to sum'),
              charts: list(object({ type: string('column, bar, line, pie, area'), title: string(), columns: list(string()) }))
            },
            ['name']
          )
        )
      },
      ['path', 'sheets']
    )
  },
  {
    name: 'sheet_edit',
    description: 'Change an Excel workbook, saved as a copy. Cells are addressed like B3.',
    inputSchema: object(
      {
        path: string(),
        operations: list(
          object(
            {
              op: { type: 'string', enum: ['set_cells', 'append_rows', 'add_column', 'format', 'add_sheet', 'add_chart'] },
              sheet: string(),
              cells: { type: 'object', description: 'set_cells: {"B3": 350, "D3": "=B3*C3"}' },
              rows: list({}, 'append_rows: objects keyed by header, or lists. Added above any totals row, which grows'),
              table: string(),
              header: string('add_column'),
              values: list({}),
              formula: string('add_column: for the first data row, such as =B2*C2'),
              range: string('format: such as B2:B9'),
              format: string('Number format such as $#,##0.00 or 0.0%'),
              bold: boolean(),
              italic: boolean(),
              fill: string('Hex colour'),
              align: { type: 'string', enum: ['left', 'center', 'right'] },
              width: { type: 'number' },
              name: string('add_sheet'),
              type: string('add_chart: column, bar, line, pie, area'),
              data: string('add_chart: labels, headings and values, such as A1:B6'),
              title: string(),
              anchor: string()
            },
            ['op']
          )
        )
      },
      ['path', 'operations']
    )
  },
  {
    name: 'doc_check',
    description: 'Check a Word or Excel file: schema and formula errors, totals that miss rows, unfilled placeholders.',
    inputSchema: object({ path: string() }, ['path']),
    annotations: { readOnlyHint: true }
  }
]

/** Used by the app to undo a write. Not offered to the model. */
export const INTERNAL_TOOLS: Tool[] = [
  { name: UNDO_TOOL, description: 'Undo a saved change.', inputSchema: object({ token: string() }, ['token']), _meta: { 'lemonade/internal': true } }
]

interface Built {
  target: Target
  data: Buffer
  diff: string[]
  notes: string[]
  warnings: string[]
  /** The source and target as they were when the result was built from them. */
  baseHash: string | null
  targetHash: string | null
}

interface Staged extends Built {
  args: string
  context: ChatContext
}

function requestMeta(meta: unknown): DocumentsRequestMeta & ChatContext {
  const raw = ((meta as Record<string, unknown> | undefined)?.[META_KEY] ?? {}) as Record<string, unknown>
  return {
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : 'default',
    chatName: typeof raw.chatName === 'string' && raw.chatName ? raw.chatName : 'Chat',
    attachments: Array.isArray(raw.attachments) ? raw.attachments.filter((a): a is string => typeof a === 'string' && isAbsolute(a)) : [],
    mode: raw.mode === 'preview' || raw.mode === 'commit' ? raw.mode : undefined,
    stagedId: typeof raw.stagedId === 'string' ? raw.stagedId : undefined
  }
}

function operationsOf(args: Record<string, unknown>): unknown[] {
  const operations = args.operations
  if (!Array.isArray(operations) || !operations.length) throw new DocumentError('Give a list of "operations".')
  return operations
}

export class Documents {
  private readonly workspace: Workspace
  private readonly staged = new Map<string, Staged>()
  private readonly undos = new Map<string, Written>()
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(
    root: string,
    private readonly engine: Engine,
    private readonly tempDir: string
  ) {
    this.workspace = new Workspace(root)
  }

  private shown(path: string): string {
    return this.workspace.display(path)
  }

  async call(name: string, args: Record<string, unknown>, meta: unknown): Promise<CallToolResult> {
    const context = requestMeta(meta)
    try {
      if (name === UNDO_TOOL) return await this.undo(args)
      if (WRITE_TOOLS.includes(name)) return await this.write(name, args, context)
      if (name === 'doc_outline') return text(await this.outline(args, context))
      if (name === 'doc_read') return text(await this.read(args, context))
      if (name === 'doc_check') return text(await this.check(args, context))
      throw new DocumentError(`Unknown tool ${name}.`)
    } catch (error) {
      if (!(error instanceof DocumentError)) console.error(`[documents] ${name} failed:`, error)
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
    }
  }

  /** The file to show for a path: the copy an edit of it would change, if there is one. */
  private async open(args: Record<string, unknown>, context: ChatContext): Promise<{ path: string; pkg: OoxmlPackage; note: string }> {
    const asked = await this.workspace.resolveReadable(args.path, context)
    if (!kindOf(asked)) {
      const use = /\.(csv|tsv|json)$/i.test(asked)
        ? ' To use its data, give it to sheet_create as data_file.'
        : /\.(md|markdown|txt)$/i.test(asked)
          ? ' To make a document from it, give it to doc_create as markdown_file.'
          : ''
      throw new DocumentError(`${basename(asked)} is not a .docx or .xlsx file.${use}`)
    }
    const target = await this.workspace.target(asked, basename(asked), kindOf(asked) === 'docx' ? '.docx' : '.xlsx', context)
    const path = target.continued ? target.path : asked
    const note = target.continued ? `(This is the copy this chat already changed, ${this.shown(path)}; the original is unchanged.)\n` : ''
    return { path, pkg: await OoxmlPackage.open(path), note }
  }

  private async outline(args: Record<string, unknown>, context: ChatContext): Promise<string> {
    const { pkg, note } = await this.open(args, context)
    return note + (pkg.kind === 'docx' ? wordOutline(await readWord(pkg)) : workbookOutline(await readWorkbook(pkg)))
  }

  private async read(args: Record<string, unknown>, context: ChatContext): Promise<string> {
    const { pkg, note } = await this.open(args, context)
    const number = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) ? v : undefined)
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
    if (pkg.kind === 'docx') {
      return note + wordRead(await readWord(pkg), { start: number(args.start), table: number(args.table), row: number(args.row), find: str(args.find) })
    }
    return note + sheetRead(await readWorkbook(pkg), { sheet: str(args.sheet), range: str(args.range), find: str(args.find) })
  }

  private async check(args: Record<string, unknown>, context: ChatContext): Promise<string> {
    const { path, pkg, note } = await this.open(args, context)
    const problems: string[] = (await this.engine.validate(path)).slice(0, 10).map((e) => `schema: ${e}`)
    const lines = [`${note}Checked ${this.shown(path)}.`]
    if (pkg.kind === 'docx') {
      const model = await readWord(pkg)
      lines.push(`${model.comments.length} comments, ${countRevisions(model)} tracked changes.`)
      problems.push(...placeholders(model.paragraphs.map((p) => p.text)))
    } else {
      const book = await loadWorkbook(path)
      const values = await this.withCopy(path, (copy) => evaluate(copy, book, this.engine))
      problems.push(...formulaErrors(null, book, values))
      for (const sheet of book.sheets) problems.push(...shortTotals(sheet))
      problems.push(...placeholders(book.sheets.flatMap((s) => [...s.cells.values()].map((c) => (typeof c.value === 'string' ? c.value : '')))))
    }
    lines.push(problems.length ? `Problems:\n- ${problems.join('\n- ')}` : 'No problems found.')
    return lines.join('\n')
  }

  private async withCopy<T>(path: string, use: (copy: string) => Promise<T>): Promise<T> {
    const dir = join(this.tempDir, randomUUID())
    await mkdir(dir, { recursive: true })
    try {
      const copy = join(dir, `copy${extname(path)}`)
      await copyFile(path, copy)
      return await use(copy)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  // ---------------------------------------------------------------- writes

  private async write(tool: string, args: Record<string, unknown>, context: DocumentsRequestMeta & ChatContext): Promise<CallToolResult> {
    const key = JSON.stringify(args)
    if (context.mode === 'commit') {
      const staged = context.stagedId ? this.staged.get(context.stagedId) : undefined
      if (!staged || staged.args !== key) throw new DocumentError('The preview expired or does not match this call. Try again.')
      this.staged.delete(context.stagedId!)
      return this.locked(staged.target.path, () => this.commit(staged))
    }

    const dir = join(this.tempDir, randomUUID())
    await mkdir(dir, { recursive: true })
    let built: Built
    try {
      built =
        tool === 'doc_edit'
          ? await this.editDocument(args, context, dir)
          : tool === 'sheet_edit'
            ? await this.editSheet(args, context, dir)
            : tool === 'doc_create'
              ? await this.createDocument(args, context, dir)
              : await this.createSheet(args, context, dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    const staged: Staged = { ...built, args: key, context }
    if (context.mode !== 'preview') return this.locked(staged.target.path, () => this.commit(staged))

    const stagedId = randomUUID()
    this.staged.set(stagedId, staged)
    for (const old of [...this.staged.keys()].slice(0, Math.max(0, this.staged.size - MAX_STAGED))) this.staged.delete(old)
    return result(`Preview only, nothing saved yet.\n${this.report(staged)}`, this.meta(staged, { stagedId }))
  }

  private async locked<T>(path: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(path) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(run)
    this.locks.set(path, next)
    try {
      return await next
    } finally {
      if (this.locks.get(path) === next) this.locks.delete(path)
    }
  }

  private async commit(staged: Staged): Promise<CallToolResult> {
    if ((await fileHash(staged.target.base)) !== staged.baseHash || (await fileHash(staged.target.path)) !== staged.targetHash) {
      throw new DocumentError('The file changed since this was prepared, so nothing was saved. Read it again and retry.')
    }
    const written = await this.workspace.write(staged.target, staged.data, staged.context, join(this.tempDir, 'backups'))
    const undoToken = randomUUID()
    this.undos.set(undoToken, written)
    const verb = staged.targetHash ? 'Updated' : 'Saved'
    const original = staged.target.source ? ' The original is unchanged.' : ''
    return result(
      `${verb} ${this.shown(staged.target.path)}.${original}\n${this.report(staged)}`,
      this.meta(staged, { undoToken })
    )
  }

  private report(staged: Built): string {
    const lines = [...staged.diff.slice(0, 40), ...(staged.diff.length > 40 ? [`… ${staged.diff.length - 40} more changes`] : [])]
    if (staged.target.continued) lines.unshift(`(Changes were applied to the copy made earlier, ${this.shown(staged.target.path)}.)`)
    if (staged.notes.length) lines.push(`Notes: ${staged.notes.join(' ')}`)
    if (staged.warnings.length) lines.push(`Check these:\n- ${staged.warnings.join('\n- ')}`)
    return lines.join('\n')
  }

  private meta(staged: Built, extra: Partial<DocumentsResultMeta>): DocumentsResultMeta {
    const from = staged.target.base ? this.shown(staged.target.base) : '/dev/null'
    return {
      path: staged.target.path,
      diff: [`--- ${from}`, `+++ ${this.shown(staged.target.path)}`, ...staged.diff].join('\n').slice(0, 20_000),
      ...(staged.warnings.length ? { warning: staged.warnings.join('; ').slice(0, 1_000) } : {}),
      ...extra
    }
  }

  private async undo(args: Record<string, unknown>): Promise<CallToolResult> {
    const token = String(args.token ?? '')
    const written = this.undos.get(token)
    if (!written) throw new DocumentError('This change can no longer be undone.')
    await written.restore()
    this.undos.delete(token)
    return text('Undone.')
  }

  private refuse(errors: string[]): void {
    if (errors.length) {
      throw new DocumentError(`Nothing was saved, because the result failed a safety check: ${errors.slice(0, 5).join('; ')}.`)
    }
  }

  private async pictures(markdown: string[], context: ChatContext): Promise<{ pictures: Map<string, Buffer>; warnings: string[] }> {
    const pictures = new Map<string, Buffer>()
    const warnings: string[] = []
    for (const source of new Set(markdown.flatMap(pictureSources))) {
      if (/^[a-z][a-z0-9+.-]+:/i.test(source) && !/^[a-z]:[\\/]/i.test(source)) continue
      try {
        const path = await this.workspace.resolveReadable(decodeURIComponent(source), context)
        if ((await stat(path)).size > MAX_PICTURE_BYTES) throw new DocumentError('it is too large')
        pictures.set(source, await readFile(path))
      } catch (error) {
        warnings.push(`image ${source} was left out: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { pictures, warnings }
  }

  /** A text or data file the model wants to build from. */
  private async sourceText(value: unknown, extensions: string[], context: ChatContext): Promise<{ text: string; name: string }> {
    const path = await this.workspace.resolveReadable(value, context)
    if (!extensions.includes(extname(path).toLowerCase())) throw new DocumentError(`Use a ${extensions.join(' or ')} file.`)
    if (isSecretPath(path) && !(await this.workspace.isAttachment(path, context))) {
      throw new DocumentError(`${basename(path)} looks like it holds secrets and was not read. Attach it to the chat if you mean to use it.`)
    }
    if ((await stat(path)).size > MAX_SOURCE_BYTES) throw new DocumentError(`${basename(path)} is too large.`)
    return { text: await readFile(path, 'utf8'), name: basename(path) }
  }

  private async editDocument(args: Record<string, unknown>, context: ChatContext, dir: string): Promise<Built> {
    const source = await this.workspace.resolveReadable(args.path, context)
    if (kindOf(source) !== 'docx') throw new DocumentError(`doc_edit changes Word files; use sheet_edit for ${basename(source)}.`)
    const operations = operationsOf(args) as WordOperation[]
    const tracked = args.tracked_changes !== false
    const target = await this.workspace.target(source, basename(source), '.docx', context)
    const base = target.base!
    const targetHash = await fileHash(target.path)
    const { pictures, warnings } = await this.pictures(
      operations.flatMap((op) => (op?.op === 'insert' && typeof op.text === 'string' ? [op.text] : [])),
      context
    )
    const data = await readFile(base)
    const before = await OoxmlPackage.load(data, basename(base))
    const pkg = await OoxmlPackage.load(data, basename(base))
    // A template's copy is a document.
    if (/\.dotx$/i.test(base)) await pkg.setContentType(DOCUMENT_PART, DOCUMENT_TYPE)
    const body = element((await pkg.xml(DOCUMENT_PART))!.documentElement!, 'body')!
    const untouched = allParagraphs(body).map((p) => ({ p, text: readParagraph(p).text }))
    const edit = await editWord(pkg, operations, { tracked, pictures })
    const output = await pkg.toBuffer()
    const file = join(dir, 'result.docx')
    await writeFile(file, output)

    const after = await OoxmlPackage.load(output, basename(target.path))
    const attached = new Set(allParagraphs(body))
    const changed = untouched.filter(({ p, text }) => !edit.targeted.has(p) && (!attached.has(p) || readParagraph(p).text !== text))
    this.refuse([
      ...(await newSchemaErrors(this.engine, base, file)),
      ...(await lostParts(before, after)),
      ...(changed.length ? [`${changed.length} paragraph(s) that no operation targeted changed`] : []),
      ...(tracked
        ? lostText(
            element((await before.xml(DOCUMENT_PART))!.documentElement!, 'body')!,
            element((await after.xml(DOCUMENT_PART))!.documentElement!, 'body')!,
            edit.revisions
          )
        : [])
    ])
    warnings.push(...placeholders(edit.diff.filter((line) => line.startsWith('+'))))
    return { target, data: output, diff: edit.diff, notes: edit.notes, warnings, baseHash: hashOf(data), targetHash }
  }

  private async editSheet(args: Record<string, unknown>, context: ChatContext, dir: string): Promise<Built> {
    const source = await this.workspace.resolveReadable(args.path, context)
    if (kindOf(source) !== 'xlsx') throw new DocumentError(`sheet_edit changes Excel files; use doc_edit for ${basename(source)}.`)
    const operations = operationsOf(args) as SheetOperation[]
    const target = await this.workspace.target(source, basename(source), '.xlsx', context)
    const base = target.base!
    const targetHash = await fileHash(target.path)
    const original = await readFile(base)
    const before = await OoxmlPackage.load(original, basename(base))
    const file = join(dir, 'result.xlsx')
    await writeFile(file, original)
    const beforeBook = await loadWorkbook(file)

    const edit = await editWorkbook(file, this.engine, operations)
    const values = await evaluate(file, await loadWorkbook(file), this.engine)
    await writeCachedValues(file, values)
    const data = await removeEngineStamps(await readFile(file), basename(target.path))
    await writeFile(file, data)

    const after = await OoxmlPackage.load(data, basename(target.path))
    const afterBook = await loadWorkbook(file)
    this.refuse([
      ...(await newSchemaErrors(this.engine, base, file)),
      ...(await lostParts(before, after)),
      ...changedCells(beforeBook, afterBook, edit)
    ])
    let moved = recalculated(beforeBook, afterBook, values, edit.shifts)
    if (moved.length) {
      const originally = await this.withCopy(base, (copy) => evaluate(copy, beforeBook, this.engine))
      moved = recalculated(beforeBook, afterBook, values, edit.shifts, originally)
    }
    const added = [...edit.touched].flatMap(([sheet, refs]) =>
      [...refs].map((ref) => afterBook.sheets.find((s) => s.name.toLowerCase() === sheet)?.cells.get(ref))
    )
    const warnings = [
      ...formulaErrors(beforeBook, afterBook, values, edit.shifts),
      ...afterBook.sheets.filter((s) => edit.touched.has(s.name.toLowerCase())).flatMap(shortTotals),
      ...placeholders(added.map((c) => (typeof c?.value === 'string' ? c.value : '')))
    ]
    return {
      target,
      data,
      diff: [...edit.diff, ...(moved.length ? ['Recalculated:', ...moved] : [])],
      notes: edit.notes,
      warnings,
      baseHash: hashOf(original),
      targetHash
    }
  }

  private async createDocument(args: Record<string, unknown>, context: ChatContext, dir: string): Promise<Built> {
    const requested = typeof args.path === 'string' ? args.path : ''
    const markdown =
      typeof args.markdown === 'string' && args.markdown.trim()
        ? args.markdown
        : args.markdown_file
          ? (await this.sourceText(args.markdown_file, ['.md', '.markdown', '.txt'], context)).text
          : ''
    if (!markdown.trim()) throw new DocumentError('Give the document as "markdown" or "markdown_file".')
    let template: { data: Buffer; name: string } | undefined
    if (args.template) {
      const path = await this.workspace.resolveReadable(args.template, context)
      template = { data: await readFile(path), name: basename(path) }
    }
    const target = await this.workspace.target(null, requested, '.docx', context)
    const targetHash = await fileHash(target.path)
    const { pictures, warnings } = await this.pictures([markdown], context)
    const title = basename(target.path, '.docx')
    const data = await createWord({ title, markdown, template, pictures })
    const file = join(dir, 'result.docx')
    await writeFile(file, data)
    this.refuse(await newSchemaErrors(this.engine, null, file))
    warnings.push(...placeholders([markdown]))
    const lines = markdown.split('\n')
    const diff = [...lines.slice(0, 60).map((l) => `+ ${l}`), ...(lines.length > 60 ? [`+ … ${lines.length - 60} more lines`] : [])]
    return { target, data, diff, notes: [], warnings, baseHash: null, targetHash }
  }

  private async sheetsOf(args: Record<string, unknown>, context: ChatContext): Promise<SheetSpec[]> {
    if (!Array.isArray(args.sheets) || !args.sheets.length) throw new DocumentError('Give at least one sheet in "sheets".')
    const sheets: SheetSpec[] = []
    for (const sheet of args.sheets as Array<SheetSpec & { data_file?: unknown }>) {
      if (!sheet?.data_file) {
        sheets.push(sheet)
        continue
      }
      const source = await this.sourceText(sheet.data_file, ['.csv', '.tsv', '.json', '.txt'], context)
      const data = parseDataFile(source.text, source.name)
      const given: ColumnSpec[] = (sheet.columns ?? []).map((c) => (typeof c === 'string' ? { header: c } : c))
      const named = (header: string): ColumnSpec | undefined => given.find((c) => c.header?.toLowerCase() === header.toLowerCase())
      const inFile = new Set(data.columns.map((h) => h.toLowerCase()))
      // Which file column each listed one takes; repeated headings are taken in turn.
      const taken = new Set<number>()
      const positions = given.map((c) => {
        const at = data.columns.findIndex((h, i) => !taken.has(i) && h.toLowerCase() === c.header?.toLowerCase())
        if (at >= 0) taken.add(at)
        return at
      })
      // A list naming every column of the file sets the order. Otherwise the file's order
      // holds, so formulas can be written against it, and other columns follow.
      const complete = given.length > 0 && taken.size === data.columns.length
      const columns: ColumnSpec[] = complete
        ? given
        : [...data.columns.map((header) => named(header) ?? { header }), ...given.filter((c) => !inFile.has(c.header?.toLowerCase()))]
      const index = complete ? positions : columns.map((_, i) => (i < data.columns.length ? i : -1))
      const rows = data.rows.map((row) => index.map((i) => (i < 0 ? null : (row[i] ?? null))))
      sheets.push({ ...sheet, columns, rows, literal: true })
    }
    return sheets
  }

  private async createSheet(args: Record<string, unknown>, context: ChatContext, dir: string): Promise<Built> {
    const sheets = await this.sheetsOf(args, context)
    const target = await this.workspace.target(null, typeof args.path === 'string' ? args.path : '', '.xlsx', context)
    const targetHash = await fileHash(target.path)
    const file = join(dir, 'result.xlsx')
    const summary = await createWorkbook(file, this.engine, sheets)
    const values = await evaluate(file, await loadWorkbook(file), this.engine)
    await writeCachedValues(file, values)
    const data = await removeEngineStamps(await readFile(file), basename(target.path), basename(target.path, '.xlsx'))
    await writeFile(file, data)
    this.refuse(await newSchemaErrors(this.engine, null, file))
    const book = await loadWorkbook(file)
    const totals = book.sheets.flatMap((sheet) =>
      [...sheet.cells.entries()]
        .filter(([, c]) => /^SUM\(/.test(c.formula ?? ''))
        .map(([ref]) => `${sheet.name}!${ref} = ${JSON.stringify(values.get(cellKey(sheet.name, ref)) ?? null)}`)
    )
    const warnings = [
      ...formulaErrors(null, book, values),
      ...book.sheets.flatMap(shortTotals),
      ...placeholders(book.sheets.flatMap((s) => [...s.cells.values()].map((c) => (typeof c.value === 'string' ? c.value : ''))))
    ]
    return { target, data, diff: [...summary, ...totals.slice(0, 10)], notes: [], warnings, baseHash: null, targetHash }
  }
}

function text(value: string): CallToolResult {
  return { content: [{ type: 'text', text: value }] }
}

function result(value: string, meta: DocumentsResultMeta): CallToolResult {
  return { content: [{ type: 'text', text: value }], _meta: { [META_KEY]: meta } }
}

/** An MCP server offering the Documents tools. */
export function createDocumentsServer(documents: Documents): Server {
  const server = new Server({ name: 'lemonade-documents', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOLS, ...INTERNAL_TOOLS] }))
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    documents.call(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>, request.params._meta)
  )
  return server
}
