// What the model is shown of a Word document: an outline, then pages of numbered
// paragraphs and tables. The numbers are what edit operations refer to.
import { countRevisions, readParagraph, type ParagraphInfo, type TableInfo, type WordModel } from './model'

export const DEFAULT_PAGE_CHARS = 8_000

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function tag(p: ParagraphInfo): string {
  if (p.heading !== undefined) return p.heading === 0 ? ' [Title]' : ` [Heading ${p.heading}]`
  if (p.list) return ` [${p.list.kind === 'bullet' ? 'bullet' : 'numbered'}${p.list.level ? ` level ${p.list.level + 1}` : ''}]`
  return p.style && !/^(normal|body text)$/i.test(p.style) ? ` [${p.style}]` : ''
}

function paragraphLine(model: WordModel, index: number): string {
  const p = model.paragraphs[index - 1]
  const notes = model.comments.filter((c) => c.paragraph === index).map((c) => `C${c.id}`)
  return `P${index}${tag(p)}: ${p.marked.replace(/\n/g, '⏎').replace(/\f/g, ' [page break] ')}${notes.length ? `  (comment ${notes.join(', ')})` : ''}`
}

function cellText(table: TableInfo, row: number, column: number): string {
  return table.rows[row].cells[column].paragraphs
    .map((p) => readParagraph(p).marked)
    .join(' / ')
    .replace(/[\n\f]/g, ' ')
}

function rowLine(table: TableInfo, row: number): string {
  const r = table.rows[row]
  const cells = r.cells.map((_, i) => cellText(table, row, i))
  const state = r.tracked ? ` (${r.tracked} row)` : ''
  return `  R${row + 1}${state}: ${cells.join(' | ')}`
}

function tableHeader(table: TableInfo, index: number): string {
  const columns = Math.max(0, ...table.rows.map((r) => r.cells.length))
  return `T${index} (table after P${table.after}: ${plural(table.rows.length, 'row')} × ${plural(columns, 'column')})`
}

export function wordOutline(model: WordModel): string {
  const lines: string[] = []
  const revisions = countRevisions(model)
  lines.push(
    `${model.pkg.name}: Word document, ${plural(model.paragraphs.length, 'paragraph')}, ${plural(model.tables.length, 'table')}, ` +
      `${plural(model.comments.length, 'comment')}, ${plural(revisions, 'tracked change')}.`
  )
  const headings = model.paragraphs.flatMap((p, i) => (p.heading !== undefined && p.text.trim() ? [{ p, i: i + 1 }] : []))
  if (headings.length) {
    lines.push('Headings:')
    for (const { p, i } of headings.slice(0, 80)) {
      lines.push(`  ${'  '.repeat(Math.max(0, (p.heading ?? 1) - 1))}P${i}${tag(p)} ${clip(p.text, 100)}`)
    }
    if (headings.length > 80) lines.push(`  … ${headings.length - 80} more`)
  } else if (model.paragraphs.length) {
    lines.push(`No headings. First lines: ${model.paragraphs.slice(0, 3).map((p, i) => `P${i + 1} "${clip(p.text, 60)}"`).join('; ')}`)
  }
  if (model.tables.length) {
    lines.push('Tables:')
    for (const [i, table] of model.tables.slice(0, 40).entries()) {
      lines.push(`  ${tableHeader(table, i + 1)}; first row: ${clip(table.rows.length ? rowLine(table, 0).replace(/^\s*R1[^:]*: /, '') : '', 120)}`)
    }
    if (model.tables.length > 40) lines.push(`  … ${model.tables.length - 40} more`)
  }
  for (const other of model.others) {
    const text = other.paragraphs.map((p) => readParagraph(p).text.trim()).filter(Boolean).join(' / ')
    if (text) lines.push(`${other.where}: ${clip(text, 160)}`)
  }
  if (model.comments.length) {
    lines.push('Comments:')
    for (const c of model.comments.slice(0, 30)) {
      lines.push(`  C${c.id} by ${c.author || 'unknown'}${c.paragraph ? ` on P${c.paragraph}` : ''}: ${clip(c.text, 160)}`)
    }
  }
  return lines.join('\n')
}

export interface WordReadOptions {
  /** Paragraph number to start at. */
  start?: number
  /** Only blocks containing this text. */
  find?: string
  /** A table number, read from `row`. */
  table?: number
  row?: number
  maxChars?: number
}

export function wordRead(model: WordModel, options: WordReadOptions = {}): string {
  const max = options.maxChars ?? DEFAULT_PAGE_CHARS

  if (options.table !== undefined) {
    const table = model.tables[options.table - 1]
    if (!table) return `There is no table ${options.table}; the document has ${plural(model.tables.length, 'table')}.`
    const out = [tableHeader(table, options.table)]
    let size = 0
    let row = Math.max(1, options.row ?? 1) - 1
    for (; row < table.rows.length && size < max; row++) {
      out.push(rowLine(table, row))
      size += out[out.length - 1].length
    }
    if (row < table.rows.length) out.push(`(more rows: doc_read with table=${options.table}, row=${row + 1})`)
    return out.join('\n')
  }

  const needle = options.find?.toLowerCase()
  const start = Math.max(1, options.start ?? 1)
  const out: string[] = []
  let size = 0
  let shown = 0
  let paragraph = 0
  let next: number | null = null
  for (const block of model.blocks) {
    if ('paragraph' in block) paragraph = block.paragraph
    // A table counts with the paragraph after it, so "start=next" never skips it.
    const position = 'paragraph' in block ? block.paragraph : paragraph + 1
    if (position < start) continue
    let text: string
    if ('paragraph' in block) {
      const p = model.paragraphs[block.paragraph - 1]
      if (needle ? !p.text.toLowerCase().includes(needle) : !p.marked.trim() && !p.list) continue
      text = paragraphLine(model, block.paragraph)
    } else {
      const table = model.tables[block.table - 1]
      const rows = table.rows.map((_, i) => rowLine(table, i))
      const matching = needle ? rows.filter((r) => r.toLowerCase().includes(needle)) : rows
      if (matching.length === 0) continue
      let used = 0
      const kept = matching.filter((r) => (used += r.length) < max / 2)
      text = [
        `${tableHeader(table, block.table)}:`,
        ...kept,
        ...(kept.length < matching.length ? [`  … ${matching.length - kept.length} more rows: doc_read with table=${block.table}`] : [])
      ].join('\n')
    }
    if (size + text.length > max && shown > 0) {
      next = position
      break
    }
    out.push(text)
    size += text.length
    shown++
  }
  if (out.length === 0) {
    return needle ? `No paragraph or table row contains "${options.find}".` : `Nothing to show from P${start}.`
  }
  out.push(
    next !== null
      ? `(more: doc_read with start=${next}; the document has ${plural(model.paragraphs.length, 'paragraph')})`
      : '(end of document)'
  )
  return out.join('\n')
}
