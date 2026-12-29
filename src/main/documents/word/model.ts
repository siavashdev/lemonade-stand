// Reading a .docx: paragraphs, tables, tracked changes, comments and the styles
// that say what they are. Everything here reads; edit.ts writes.
import type { Document, Element } from '@xmldom/xmldom'
import { DocumentError } from '../errors'
import { element, elements, NS, OoxmlPackage, REL_TYPE, wAttr } from '../ooxml'

export const DOCUMENT_PART = 'word/document.xml'

/** A piece of a paragraph's current text and the XML that holds it. */
export interface Segment {
  run: Element
  node: Element
  start: number
  end: number
  /** Inside a field (a TOC, a cross-reference), whose text Word regenerates. */
  inField: boolean
}

export interface ParagraphText {
  /** The text as it reads now: insertions included, deletions left out. */
  text: string
  /** The same with tracked changes marked as {+added+} and [-removed-]. */
  marked: string
  segments: Segment[]
}

export function readParagraph(p: Element): ParagraphText {
  let text = ''
  const segments: Segment[] = []
  const marks: Array<{ kind: 'same' | 'ins' | 'del'; text: string }> = []
  // One entry per open field: true while still in its instruction code.
  const fields: boolean[] = []

  const mark = (kind: 'same' | 'ins' | 'del', s: string): void => {
    const last = marks[marks.length - 1]
    if (last?.kind === kind) last.text += s
    else if (s) marks.push({ kind, text: s })
  }

  const run = (r: Element, state: 'same' | 'ins' | 'del'): void => {
    for (const node of elements(r)) {
      let s: string | null = null
      switch (node.localName) {
        case 't':
        case 'delText':
          s = node.textContent ?? ''
          break
        case 'tab':
          s = '\t'
          break
        case 'br':
          s = wAttr(node, 'type') === 'page' ? '\f' : '\n'
          break
        case 'cr':
          s = '\n'
          break
        case 'noBreakHyphen':
          s = '-'
          break
        case 'sym':
          s = '?'
          break
        case 'fldChar': {
          const type = wAttr(node, 'fldCharType')
          if (type === 'begin') fields.push(true)
          else if (type === 'separate' && fields.length) fields[fields.length - 1] = false
          else if (type === 'end') fields.pop()
          break
        }
        case 'drawing':
        case 'pict':
        case 'object':
          mark(state, '[image]')
          break
        case 'footnoteReference':
        case 'endnoteReference':
          mark(state, '[note]')
          break
      }
      if (s === null || fields.some(Boolean)) continue
      if (state === 'del' || node.localName === 'delText') {
        mark('del', s)
        continue
      }
      mark(state, s)
      segments.push({ run: r, node, start: text.length, end: text.length + s.length, inField: fields.length > 0 })
      text += s
    }
  }

  const visit = (node: Element, state: 'same' | 'ins' | 'del'): void => {
    for (const child of elements(node)) {
      switch (child.localName) {
        case 'r':
          run(child, state)
          break
        case 'ins':
        case 'moveTo':
          visit(child, 'ins')
          break
        case 'del':
        case 'moveFrom':
          visit(child, 'del')
          break
        case 'hyperlink':
        case 'smartTag':
        case 'fldSimple':
        case 'customXml':
        case 'dir':
        case 'bdo':
          visit(child, state)
          break
        case 'sdt': {
          const content = element(child, 'sdtContent')
          if (content) visit(content, state)
          break
        }
        case 'oMath':
        case 'oMathPara':
          mark(state, '[equation]')
          break
      }
    }
  }

  visit(p, 'same')
  const marked = marks
    .map((m) => (m.kind === 'ins' ? `{+${m.text}+}` : m.kind === 'del' ? `[-${m.text}-]` : m.text))
    .join('')
  return { text, marked, segments }
}

/** Paragraphs and tables directly in a container, looking through content controls. */
export function blockElements(container: Element): Element[] {
  const out: Element[] = []
  for (const child of elements(container)) {
    if (child.localName === 'p' || child.localName === 'tbl') out.push(child)
    else if (child.localName === 'sdt') {
      const content = element(child, 'sdtContent')
      if (content) out.push(...blockElements(content))
    } else if (['customXml', 'ins', 'del', 'moveFrom', 'moveTo'].includes(child.localName ?? '')) {
      out.push(...blockElements(child))
    }
  }
  return out
}

function wrapped(container: Element, name: string): Element[] {
  return elements(container).flatMap((child) => {
    if (child.localName === name) return [child]
    if (child.localName === 'sdt') {
      const content = element(child, 'sdtContent')
      return content ? wrapped(content, name) : []
    }
    return []
  })
}

export interface CellInfo {
  el: Element
  paragraphs: Element[]
}

export interface RowInfo {
  el: Element
  cells: CellInfo[]
  tracked?: 'inserted' | 'deleted'
}

export interface TableInfo {
  el: Element
  rows: RowInfo[]
  /** The number of the paragraph it follows (0 when it comes first). */
  after: number
}

export function readTable(tbl: Element): Omit<TableInfo, 'after'> {
  const rows = wrapped(tbl, 'tr').map((tr): RowInfo => {
    const trPr = element(tr, 'trPr')
    return {
      el: tr,
      cells: wrapped(tr, 'tc').map((tc) => ({ el: tc, paragraphs: allParagraphs(tc) })),
      ...(element(trPr, 'ins') ? { tracked: 'inserted' as const } : element(trPr, 'del') ? { tracked: 'deleted' as const } : {})
    }
  })
  return { el: tbl, rows }
}

/** Every paragraph in a container, including those inside its tables. */
export function allParagraphs(container: Element): Element[] {
  return blockElements(container).flatMap((block) =>
    block.localName === 'p' ? [block] : wrapped(block, 'tr').flatMap((tr) => wrapped(tr, 'tc').flatMap(allParagraphs))
  )
}

export interface StyleInfo {
  id: string
  name: string
  type: string
  /** 1-9 for headings, 0 for the title. */
  heading?: number
  numId?: string
}

async function readStyles(pkg: OoxmlPackage): Promise<Map<string, StyleInfo>> {
  const out = new Map<string, StyleInfo>()
  const part = (await partOfType(pkg, REL_TYPE.styles)) ?? 'word/styles.xml'
  const doc = await pkg.xml(part)
  for (const style of doc?.documentElement ? elements(doc.documentElement, 'style') : []) {
    const id = wAttr(style, 'styleId')
    if (!id) continue
    const name = wAttr(element(style, 'name'), 'val') ?? id
    const outline = wAttr(element(element(style, 'pPr'), 'outlineLvl'), 'val')
    const byName = /^heading (\d)$/i.exec(name)
    const heading = /^title$/i.test(name) ? 0 : byName ? Number(byName[1]) : outline !== null && Number(outline) < 9 ? Number(outline) + 1 : undefined
    const numId = wAttr(element(element(element(style, 'pPr'), 'numPr'), 'numId'), 'val') ?? undefined
    out.set(id, { id, name, type: wAttr(style, 'type') ?? 'paragraph', heading, numId })
  }
  return out
}

/** numId -> level -> whether that level is a bullet or a number. */
async function readNumbering(pkg: OoxmlPackage): Promise<Map<string, Map<number, 'bullet' | 'number'>>> {
  const out = new Map<string, Map<number, 'bullet' | 'number'>>()
  const part = await partOfType(pkg, REL_TYPE.numbering)
  const root = part ? (await pkg.xml(part))?.documentElement : undefined
  if (!root) return out
  const abstract = new Map<string, Map<number, 'bullet' | 'number'>>()
  for (const def of elements(root, 'abstractNum')) {
    const levels = new Map<number, 'bullet' | 'number'>()
    for (const lvl of elements(def, 'lvl')) {
      const format = wAttr(element(lvl, 'numFmt'), 'val')
      levels.set(Number(wAttr(lvl, 'ilvl') ?? 0), format === 'bullet' ? 'bullet' : 'number')
    }
    abstract.set(wAttr(def, 'abstractNumId') ?? '', levels)
  }
  for (const num of elements(root, 'num')) {
    const levels = abstract.get(wAttr(element(num, 'abstractNumId'), 'val') ?? '')
    if (levels) out.set(wAttr(num, 'numId') ?? '', levels)
  }
  return out
}

export async function partOfType(pkg: OoxmlPackage, type: string): Promise<string | undefined> {
  return (await pkg.relationships(DOCUMENT_PART)).find((r) => r.type === type && !r.external && pkg.has(r.target))?.target
}

export interface ParagraphInfo extends ParagraphText {
  el: Element
  styleId?: string
  style?: string
  heading?: number
  list?: { kind: 'bullet' | 'number'; level: number; numId: string }
}

export interface CommentInfo {
  id: string
  author: string
  text: string
  paragraph?: number
}

export interface OtherText {
  where: string
  part: string
  paragraphs: Element[]
}

export interface WordModel {
  pkg: OoxmlPackage
  document: Document
  body: Element
  /** Body paragraphs and tables in reading order. */
  blocks: Array<{ paragraph: number } | { table: number }>
  paragraphs: ParagraphInfo[]
  tables: TableInfo[]
  /** Headers, footers, footnotes and endnotes. */
  others: OtherText[]
  comments: CommentInfo[]
  styles: Map<string, StyleInfo>
  numbering: Map<string, Map<number, 'bullet' | 'number'>>
}

export function paragraphInfo(
  el: Element,
  styles: Map<string, StyleInfo>,
  numbering: Map<string, Map<number, 'bullet' | 'number'>>
): ParagraphInfo {
  const pPr = element(el, 'pPr')
  const styleId = wAttr(element(pPr, 'pStyle'), 'val') ?? undefined
  const style = styleId ? styles.get(styleId) : undefined
  const outline = wAttr(element(pPr, 'outlineLvl'), 'val')
  const numPr = element(pPr, 'numPr')
  const numId = wAttr(element(numPr, 'numId'), 'val') ?? style?.numId
  const level = Number(wAttr(element(numPr, 'ilvl'), 'val') ?? 0)
  const kind = numId && numId !== '0' ? numbering.get(numId)?.get(level) : undefined
  return {
    el,
    ...readParagraph(el),
    styleId,
    style: style?.name ?? styleId,
    heading: style?.heading ?? (outline !== null && Number(outline) < 9 ? Number(outline) + 1 : undefined),
    ...(kind ? { list: { kind, level, numId: numId! } } : {})
  }
}

export async function readWord(pkg: OoxmlPackage): Promise<WordModel> {
  if (pkg.kind !== 'docx') throw new DocumentError(`${pkg.name} is not a Word document.`)
  const document = (await pkg.xml(DOCUMENT_PART))!
  const body = element(document.documentElement!, 'body')
  if (!body) throw new DocumentError(`${pkg.name} has no body.`)
  const styles = await readStyles(pkg)
  const numbering = await readNumbering(pkg)

  const blocks: WordModel['blocks'] = []
  const paragraphs: ParagraphInfo[] = []
  const tables: TableInfo[] = []
  for (const block of blockElements(body)) {
    if (block.localName === 'p') {
      paragraphs.push(paragraphInfo(block, styles, numbering))
      blocks.push({ paragraph: paragraphs.length })
    } else {
      tables.push({ ...readTable(block), after: paragraphs.length })
      blocks.push({ table: tables.length })
    }
  }

  const others: OtherText[] = []
  const rels = await pkg.relationships(DOCUMENT_PART)
  const counts = new Map<string, number>()
  for (const rel of rels) {
    const where = { [REL_TYPE.header]: 'header', [REL_TYPE.footer]: 'footer', [REL_TYPE.footnotes]: 'footnotes', [`${NS.r}/endnotes`]: 'endnotes' }[rel.type]
    if (!where || rel.external || !pkg.has(rel.target)) continue
    const root = (await pkg.xml(rel.target))?.documentElement
    if (!root) continue
    const n = (counts.get(where) ?? 0) + 1
    counts.set(where, n)
    const containers = where === 'footnotes' || where === 'endnotes' ? elements(root).filter((e) => !wAttr(e, 'type')) : [root]
    others.push({ where: n > 1 ? `${where} ${n}` : where, part: rel.target, paragraphs: containers.flatMap(allParagraphs) })
  }

  const comments: CommentInfo[] = []
  const commentsPart = await partOfType(pkg, REL_TYPE.comments)
  const commentRoot = commentsPart ? (await pkg.xml(commentsPart))?.documentElement : undefined
  for (const comment of commentRoot ? elements(commentRoot, 'comment') : []) {
    const id = wAttr(comment, 'id') ?? ''
    const anchored = paragraphs.findIndex((p) =>
      Array.from(p.el.getElementsByTagNameNS(NS.w, 'commentRangeStart')).some((e) => wAttr(e, 'id') === id) ||
      Array.from(p.el.getElementsByTagNameNS(NS.w, 'commentReference')).some((e) => wAttr(e, 'id') === id)
    )
    comments.push({
      id,
      author: wAttr(comment, 'author') ?? '',
      text: elements(comment, 'p').map((p) => readParagraph(p).text).join('\n'),
      ...(anchored >= 0 ? { paragraph: anchored + 1 } : {})
    })
  }

  return { pkg, document, body, blocks, paragraphs, tables, others, comments, styles, numbering }
}

/** Number of tracked insertions, deletions and format changes in the body. */
export function countRevisions(model: WordModel): number {
  return ['ins', 'del', 'moveFrom', 'moveTo', 'pPrChange', 'rPrChange'].reduce(
    (sum, name) => sum + model.document.getElementsByTagNameNS(NS.w, name).length,
    0
  )
}
