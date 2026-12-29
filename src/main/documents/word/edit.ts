// Edits to an existing Word document, as tracked changes by default. Runs are split
// at exact character offsets, so only what changes is touched and every other run
// keeps its formatting.
import type { Document, Element, Node } from '@xmldom/xmldom'
import { DocumentError } from '../errors'
import { descendants, element, elements, NS, OoxmlPackage, REL_TYPE, wAttr } from '../ooxml'
import { hasLists, markdownToBlocks } from './blocks'
import { cleanText, el, PARAGRAPH_ORDER, properties, setInOrder, textElement, textNodes } from './dom'
import { DOCUMENT_PART, partOfType, readParagraph, readWord, type ParagraphInfo, type TableInfo, type WordModel } from './model'
import { blockTarget } from './resources'

export const AUTHOR = 'Lemonade'

/** Picks the revisions one edit made, by their ids. Earlier ones, and the rest of a
 * split insertion, stay whose they were. */
export function ownRevision(revisions: ReadonlySet<string>): (revision: Element) => boolean {
  return (e) => wAttr(e, 'author') === AUTHOR && revisions.has(wAttr(e, 'id') ?? '')
}

export type WordOperation =
  | { op: 'replace'; find: string; with: string; paragraph?: number; all?: boolean }
  | { op: 'insert'; text: string; after?: number; before?: number; after_table?: number }
  | { op: 'delete'; paragraph?: number; find?: string }
  | { op: 'set_style'; style: string; paragraph?: number; find?: string }
  | { op: 'comment'; text: string; paragraph?: number; find?: string }
  | { op: 'add_row'; table: number; cells: string[]; after_row?: number }
  | { op: 'delete_row'; table: number; row: number }
  | { op: 'set_cell'; table: number; row: number; column: number; text: string }

export interface WordEditResult {
  /** Lines for the approval card: what was removed and added, and where. */
  diff: string[]
  notes: string[]
  /** Paragraphs the edit meant to change. Everything else must be untouched. */
  targeted: Set<Element>
  /** The ids of this edit's revisions. */
  revisions: ReadonlySet<string>
}

const COMMENTS_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml'
// Elements that must always keep a paragraph.
const CONTAINERS = new Set(['tc', 'hdr', 'ftr', 'footnote', 'endnote', 'comment', 'txbxContent'])

/** A place text can be: a paragraph and what to call it. */
interface Place {
  p: Element
  label: string
  part: string
  paragraph?: number
}

class Revisions {
  private next: number
  readonly created = new Set<string>()
  readonly date = new Date().toISOString().replace(/\.\d+Z$/, 'Z')

  constructor(doc: Document, readonly tracked: boolean, readonly author = AUTHOR) {
    let max = 0
    for (const node of Array.from(doc.getElementsByTagNameNS(NS.w, '*'))) {
      const id = Number(node.getAttributeNS(NS.w, 'id'))
      if (Number.isFinite(id) && id > max) max = id
    }
    this.next = max + 1
  }

  attributes(): Record<string, string> {
    const id = String(this.next++)
    this.created.add(id)
    return { 'w:id': id, 'w:author': this.author, 'w:date': this.date }
  }

  /** An id for the rest of an earlier insertion that had to be split. */
  splitId(): string {
    return String(this.next++)
  }

  /** An insertion made by this edit. */
  mine(node: Node | null): boolean {
    return !!node && (node as Element).localName === 'ins' && this.created.has(wAttr(node as Element, 'id') ?? '')
  }
}

// ---------------------------------------------------------------- run surgery

const TEXT_CHILDREN = new Set(['t', 'tab', 'br', 'cr', 'noBreakHyphen', 'softHyphen'])

/** Move `node` and everything after it in its run into a new run that follows. */
function splitRunBefore(run: Element, node: Element): Element {
  const next = run.cloneNode(false) as Element
  const rPr = element(run, 'rPr')
  if (rPr) next.appendChild(rPr.cloneNode(true))
  for (let child: Node | null = node; child; ) {
    const following: Node | null = child.nextSibling
    next.appendChild(child)
    child = following
  }
  run.parentNode!.insertBefore(next, run.nextSibling)
  return next
}

function hasContentBefore(node: Element): boolean {
  for (let prev = node.previousSibling; prev; prev = prev.previousSibling) {
    if (prev.nodeType === 1 && (prev as Element).localName !== 'rPr') return true
  }
  return false
}

/** Make `offset` in the paragraph's current text a boundary between runs. */
function splitAt(p: Element, offset: number): void {
  const { segments } = readParagraph(p)
  const inside = segments.find((s) => s.start < offset && offset < s.end)
  if (inside) {
    const text = inside.node.textContent ?? ''
    const tail = textElement(p.ownerDocument!, text.slice(offset - inside.start))
    inside.node.textContent = text.slice(0, offset - inside.start)
    inside.node.setAttributeNS(NS.xml, 'xml:space', 'preserve')
    inside.run.insertBefore(tail, inside.node.nextSibling)
    splitRunBefore(inside.run, tail)
    return
  }
  const starting = segments.find((s) => s.start === offset && s.end > offset)
  if (starting && hasContentBefore(starting.node)) splitRunBefore(starting.run, starting.node)
}

/** Separate pictures, note marks and field characters from the text in a run, so
 * removing text never removes them. */
function isolateText(run: Element): void {
  let current = run
  for (;;) {
    const children = elements(current).filter((c) => c.localName !== 'rPr')
    const index = children.findIndex((c, i) => i > 0 && TEXT_CHILDREN.has(c.localName!) !== TEXT_CHILDREN.has(children[i - 1].localName!))
    if (index < 0) return
    current = splitRunBefore(current, children[index])
  }
}

/** The runs holding the text from `from` to `to`, split so they hold nothing else. */
function runsBetween(p: Element, from: number, to: number): Element[] {
  for (const s of readParagraph(p).segments) {
    if (s.end > from && s.start < to) isolateText(s.run)
  }
  splitAt(p, to)
  splitAt(p, from)
  const selected = readParagraph(p).segments.filter((s) => s.start >= from && s.end <= to && s.end > s.start)
  if (selected.some((s) => s.inField || (s.run.parentNode as Element).localName === 'fldSimple')) {
    throw new DocumentError('That text is produced by a field (such as a table of contents or cross-reference) and cannot be edited.')
  }
  return [...new Set(selected.map((s) => s.run))]
}

function copyRunProperties(run: Element | undefined): Element | undefined {
  const rPr = run && element(run, 'rPr')
  if (!rPr) return undefined
  const copy = rPr.cloneNode(true) as Element
  for (const change of elements(copy, 'rPrChange')) copy.removeChild(change)
  return copy
}

function textRun(doc: Document, text: string, rPr?: Element): Element {
  const r = el(doc, 'w:r')
  if (rPr) r.appendChild(rPr.cloneNode(true))
  for (const node of textNodes(doc, text)) r.appendChild(node)
  return r
}

function toDeletedText(run: Element): void {
  const doc = run.ownerDocument!
  for (const node of elements(run)) {
    if (node.localName !== 't' && node.localName !== 'instrText') continue
    const replacement = node.localName === 't' ? textElement(doc, node.textContent ?? '', 'w:delText') : el(doc, 'w:delInstrText', { 'xml:space': 'preserve' }, node.textContent ?? '')
    run.replaceChild(replacement, node)
  }
}

/** Remove runs, or mark them as a tracked deletion. */
function deleteRuns(runs: Element[], rev: Revisions): void {
  let group: Element | null = null
  for (const run of runs) {
    const parent = run.parentNode as Element
    // Text this edit itself added just disappears, as it would in Word.
    if (!rev.tracked || rev.mine(parent)) {
      parent.removeChild(run)
      if (rev.mine(parent) && elements(parent).length === 0) parent.parentNode!.removeChild(parent)
      continue
    }
    if (!group || group.parentNode !== parent || group.nextSibling !== run) {
      group = el(run.ownerDocument!, 'w:del', rev.attributes())
      parent.insertBefore(group, run)
    }
    toDeletedText(run)
    group.appendChild(run)
  }
}

/** Insert a run next to `anchor` as a tracked insertion, never nesting one
 * insertion inside another. */
function insertRun(run: Element, parent: Element, before: Node | null, rev: Revisions): void {
  if (!rev.tracked || rev.mine(parent)) {
    parent.insertBefore(run, before)
    return
  }
  const wrapper = el(run.ownerDocument!, 'w:ins', rev.attributes(), run)
  if (parent.localName !== 'ins') {
    parent.insertBefore(wrapper, before)
    return
  }
  // Inside an earlier insertion: split it around the new one.
  const rest = parent.cloneNode(false) as Element
  rest.setAttributeNS(NS.w, 'w:id', rev.splitId())
  for (let node = before; node; ) {
    const following: Node | null = node.nextSibling
    rest.appendChild(node)
    node = following
  }
  const outer = parent.parentNode!
  outer.insertBefore(wrapper, parent.nextSibling)
  if (rest.firstChild) outer.insertBefore(rest, wrapper.nextSibling)
}

/** Replace the text from `from` to `to` in a paragraph. */
function replaceRange(p: Element, from: number, to: number, text: string, rev: Revisions): void {
  const doc = p.ownerDocument!
  if (from < to) {
    const runs = runsBetween(p, from, to)
    if (runs.length === 0) return
    const style = copyRunProperties(runs[0])
    const last = runs[runs.length - 1]
    // Holds the place while the old runs are removed.
    const point = doc.createElementNS(null, 'point')
    last.parentNode!.insertBefore(point, last.nextSibling)
    deleteRuns(runs, rev)
    if (text) insertRun(textRun(doc, text, style), point.parentNode as Element, point, rev)
    const host = point.parentNode as Element
    host.removeChild(point)
    if (host.localName === 'ins' && elements(host).length === 0) host.parentNode!.removeChild(host)
    return
  }
  if (!text) return
  splitAt(p, from)
  const { segments } = readParagraph(p)
  const previous = [...segments].reverse().find((s) => s.end === from && s.end > s.start)
  const next = segments.find((s) => s.start === from && s.end > s.start)
  const source = previous ?? next
  if (source?.inField) throw new DocumentError('Text cannot be added inside a field.')
  const run = textRun(doc, text, copyRunProperties(source?.run))
  if (previous) {
    const parent = previous.run.parentNode as Element
    // Typing at the end of a link continues after the link, not inside it.
    const leavesLink = parent.localName === 'hyperlink' && next?.run.parentNode !== parent
    if (leavesLink) insertRun(run, parent.parentNode as Element, parent.nextSibling, rev)
    else insertRun(run, parent, previous.run.nextSibling, rev)
  } else if (next) {
    insertRun(run, next.run.parentNode as Element, next.run, rev)
  } else {
    insertRun(run, p, null, rev)
  }
}

// ---------------------------------------------------------------- word diff

function words(text: string): string[] {
  return text.match(/[\p{L}\p{M}\p{N}_]+|\s|./gu) ?? []
}

interface Hunk {
  from: number
  to: number
  text: string
}

/** The smallest word-level changes that turn `before` into `after`. */
export function wordHunks(before: string, after: string): Hunk[] {
  const a = words(before)
  const b = words(after)
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const x = a.slice(head, a.length - tail)
  const y = b.slice(head, b.length - tail)
  const offset = a.slice(0, head).join('').length
  if (x.length === 0 && y.length === 0) return []
  if (x.length * y.length > 4_000_000) return [{ from: offset, to: offset + x.join('').length, text: y.join('') }]

  const table = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1))
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      table[i][j] = x[i] === y[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  const hunks: Array<Hunk & { gap: boolean }> = []
  let i = 0
  let j = 0
  let position = offset
  let open: (Hunk & { gap: boolean }) | null = null
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      if (open) hunks.push(open)
      open = null
      position += x[i].length
      i++
      j++
      continue
    }
    open ??= { from: position, to: position, text: '', gap: false }
    if (j >= y.length || (i < x.length && table[i + 1][j] >= table[i][j + 1])) {
      position += x[i].length
      open.to = position
      i++
    } else {
      open.text += y[j]
      j++
    }
  }
  if (open) hunks.push(open)

  // Changes separated only by spaces read better as one.
  const merged: Hunk[] = []
  for (const hunk of hunks) {
    const last = merged[merged.length - 1]
    const gap = last ? before.slice(last.to, hunk.from) : ''
    if (last && /^\s*$/.test(gap)) {
      last.text += gap + hunk.text
      last.to = hunk.to
    } else {
      merged.push({ from: hunk.from, to: hunk.to, text: hunk.text })
    }
  }
  return merged
}

// ---------------------------------------------------------------- finding

/** Straight and curly quotes, dashes and odd spaces match each other. Every
 * replacement is one character, so offsets are unchanged. */
function loose(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201a\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u2033]/g, '"')
    .replace(/[\u2013\u2014\u2011]/g, '-')
    .replace(/\u00a0/g, ' ')
}

export function occurrences(text: string, find: string): number[] {
  const haystack = loose(text)
  const needle = loose(find)
  const out: number[] = []
  for (let at = haystack.indexOf(needle); at >= 0 && needle; at = haystack.indexOf(needle, at + needle.length)) out.push(at)
  return out
}

function places(model: WordModel): Place[] {
  const out: Place[] = []
  model.paragraphs.forEach((p, i) => out.push({ p: p.el, label: `P${i + 1}`, part: DOCUMENT_PART, paragraph: i + 1 }))
  model.tables.forEach((table, t) =>
    table.rows.forEach((row, r) =>
      row.cells.forEach((cell, c) => cell.paragraphs.forEach((p) => out.push({ p, label: `T${t + 1} R${r + 1} C${c + 1}`, part: DOCUMENT_PART })))
    )
  )
  for (const other of model.others) for (const p of other.paragraphs) out.push({ p, label: other.where, part: other.part })
  return out
}

function paragraphAt(model: WordModel, number: number): ParagraphInfo {
  const p = model.paragraphs[number - 1]
  if (!p) throw new DocumentError(`There is no paragraph P${number}; the document has ${model.paragraphs.length}. Read it again with doc_read.`)
  return p
}

function tableAt(model: WordModel, number: number): TableInfo {
  const t = model.tables[number - 1]
  if (!t) throw new DocumentError(`There is no table T${number}; the document has ${model.tables.length}.`)
  return t
}

/** The one paragraph an operation means, by number or by the text in it. */
function onePlace(model: WordModel, all: Place[], target: { paragraph?: number; find?: string }, what: string): Place {
  if (target.paragraph !== undefined) {
    paragraphAt(model, target.paragraph)
    const place = all.find((p) => p.paragraph === target.paragraph)!
    if (target.find && occurrences(readParagraph(place.p).text, target.find).length === 0) {
      throw new DocumentError(`P${target.paragraph} does not contain "${target.find}". Read the document again with doc_read.`)
    }
    return place
  }
  if (!target.find) throw new DocumentError(`${what} needs a paragraph number or the text to find.`)
  const matches = all.filter((p) => occurrences(readParagraph(p.p).text, target.find!).length > 0)
  if (matches.length === 0) throw new DocumentError(notFound(all, target.find))
  if (matches.length > 1) {
    throw new DocumentError(`"${target.find}" is in ${matches.length} places (${matches.slice(0, 8).map((m) => m.label).join(', ')}). Give the paragraph number.`)
  }
  return matches[0]
}

function notFound(all: Place[], find: string): string {
  const words = loose(find.toLowerCase()).split(/\s+/).filter((w) => w.length > 2)
  let best: { place: Place; score: number; text: string } | null = null
  for (const place of all) {
    const text = readParagraph(place.p).text
    const low = loose(text.toLowerCase())
    const score = words.filter((w) => low.includes(w)).length
    if (score > 0 && (!best || score > best.score)) best = { place, score, text }
  }
  return `"${find}" was not found. Copy the text exactly as doc_read shows it.` +
    (find.includes(' | ') ? ' The " | " separates table cells; change a cell with set_cell (table, row, column, text).' : '') +
    (best ? ` The closest is ${best.place.label}: "${best.text.slice(0, 200)}"` : '')
}

// ---------------------------------------------------------------- operations

function markParagraph(p: Element, kind: 'ins' | 'del', rev: Revisions): void {
  const rPr = properties(properties(p, 'w:pPr'), 'w:rPr')
  for (const old of elements(rPr, kind)) rPr.removeChild(old)
  // The mark's revisions come before its formatting, an insertion before a deletion.
  const next = kind === 'ins' ? rPr.firstChild : (elements(rPr).find((c) => c.localName !== 'ins') ?? null)
  rPr.insertBefore(el(p.ownerDocument!, `w:${kind}`, rev.attributes()), next)
}

/** Every run in a paragraph that still shows, including those in links and fields. */
function liveRuns(p: Element): Element[] {
  const out: Element[] = []
  const walk = (node: Element): void => {
    for (const child of elements(node)) {
      if (child.localName === 'r') out.push(child)
      else if (['hyperlink', 'ins', 'moveTo', 'smartTag', 'sdt', 'sdtContent', 'fldSimple', 'customXml'].includes(child.localName!)) walk(child)
    }
  }
  walk(p)
  return out
}

/** A field, such as a table of contents, is removed whole or not at all. */
function assertWholeFields(paragraphs: Element[], what: string): void {
  const refuse = new DocumentError(
    `${what} is part of a table of contents or another field that spans paragraphs, so it cannot be removed here. Update or remove it in Word.`
  )
  let depth = 0
  for (const p of paragraphs) {
    for (const run of liveRuns(p)) {
      for (const mark of elements(run, 'fldChar')) {
        const type = wAttr(mark, 'fldCharType')
        if (type === 'begin') depth++
        else if (depth === 0) throw refuse
        else if (type === 'end') depth--
      }
    }
  }
  if (depth > 0) throw refuse
}

/**
 * Track (or make) the removal of a whole paragraph. Untracked removals are only
 * queued, so later operations can still be placed by it.
 */
function removeParagraph(p: Element, what: string, rev: Revisions, notes: string[], removals: Element[]): void {
  assertWholeFields([p], what)
  const parent = p.parentNode as Element
  const sectionBreak = !!element(element(p, 'pPr'), 'sectPr')
  if (!rev.tracked) {
    if (sectionBreak) for (const run of liveRuns(p)) run.parentNode!.removeChild(run)
    else removals.push(p)
    return
  }
  deleteRuns(liveRuns(p), rev)
  if (sectionBreak) notes.push('A paragraph that ends a section was emptied but kept, so the page layout stays.')
  else if (!CONTAINERS.has(parent.localName!) || elements(parent, 'p').pop() !== p) markParagraph(p, 'del', rev)
}

/** Make the queued removals, keeping the paragraph a cell or header must have. */
function applyRemovals(removals: Element[]): void {
  for (const node of removals) {
    const parent = node.parentNode as Element | null
    if (!parent) continue
    if (node.localName === 'p' && CONTAINERS.has(parent.localName!) && elements(parent, 'p').length === 1) {
      for (const run of liveRuns(node)) run.parentNode!.removeChild(run)
      continue
    }
    parent.removeChild(node)
    if (node.localName === 'tr' && !elements(parent, 'tr').length) parent.parentNode!.removeChild(parent)
  }
}

/** Track (or just apply) an inserted paragraph or table. */
function markInserted(block: Element, rev: Revisions): void {
  if (!rev.tracked) return
  const wrap = (p: Element): void => {
    for (const run of liveRuns(p)) {
      const wrapper = el(p.ownerDocument!, 'w:ins', rev.attributes())
      run.parentNode!.insertBefore(wrapper, run)
      wrapper.appendChild(run)
    }
    markParagraph(p, 'ins', rev)
  }
  if (block.localName === 'p') {
    wrap(block)
    return
  }
  for (const tr of elements(block, 'tr')) {
    markRow(tr, 'ins', rev)
    for (const tc of elements(tr, 'tc')) for (const p of elements(tc, 'p')) wrap(p)
  }
}

function markRow(tr: Element, kind: 'ins' | 'del', rev: Revisions): void {
  let trPr = element(tr, 'trPr')
  if (!trPr) {
    trPr = el(tr.ownerDocument!, 'w:trPr')
    const first = elements(tr).find((c) => c.localName !== 'tblPrEx')
    tr.insertBefore(trPr, first ?? null)
  }
  // An insertion comes before a deletion, and both before a record of changed properties.
  const next = elements(trPr).find((c) => c.localName === 'trPrChange' || (kind === 'ins' && c.localName === 'del'))
  trPr.insertBefore(el(tr.ownerDocument!, `w:${kind}`, rev.attributes()), next ?? null)
}

/** A copied row must not carry the original's tracked changes. */
function dropRevisionMarks(row: Element): void {
  for (const name of ['ins', 'del', 'trPrChange', 'tcPrChange', 'pPrChange', 'rPrChange', 'cellIns', 'cellDel', 'cellMerge', 'tblPrExChange']) {
    for (const mark of descendants(row, name)) {
      const parent = mark.parentNode as Element
      if (['trPr', 'tcPr', 'pPr', 'rPr', 'tblPrEx'].includes(parent.localName!)) parent.removeChild(mark)
    }
  }
}

/** Cloned content must not reuse the original's paragraph ids. */
function dropIds(node: Element): void {
  for (const attribute of Array.from(node.attributes)) {
    if (attribute.localName === 'paraId' || attribute.localName === 'textId') node.removeAttributeNode(attribute)
  }
  for (const child of elements(node)) dropIds(child)
}

/** Body text formatting to copy onto inserted paragraphs, from the nearest one. */
function bodyFormatting(model: WordModel, near: number): { pPr?: Element; rPr?: Element } {
  const order = [...Array(model.paragraphs.length).keys()].sort((a, b) => Math.abs(a - near + 1) - Math.abs(b - near + 1))
  const body = order.map((i) => model.paragraphs[i]).filter((p) => p.heading === undefined && !p.list && p.text.trim())
  // A real sentence says more about body formatting than a caption or a label.
  const source = body.find((p) => p.text.trim().length > 30) ?? body[0]
  if (!source) return {}
  const pPr = element(source.el, 'pPr')?.cloneNode(true) as Element | undefined
  if (pPr) for (const child of elements(pPr)) if (['sectPr', 'pPrChange', 'rPr', 'numPr'].includes(child.localName!)) pPr.removeChild(child)
  return { pPr, rPr: copyRunProperties(source.segments[0]?.run) }
}

/** Keep the document's curly quotes when the model typed straight ones. */
function matchQuotes(text: string, original: string, find: string): string {
  let out = text
  if (/[\u201c\u201d]/.test(original) && !/[\u201c\u201d]/.test(find)) {
    out = out.replace(/(^|[\s([{\u2014-])"/g, '$1\u201c').replace(/"/g, '\u201d')
  }
  if (/[\u2018\u2019]/.test(original) && !/[\u2018\u2019]/.test(find)) {
    out = out.replace(/(^|[\s([{\u2014-])'/g, '$1\u2018').replace(/'/g, '\u2019')
  }
  return out
}

const STYLE_ALIASES: Record<string, string> = {
  title: 'Title', 'heading 1': 'Heading1', 'heading 2': 'Heading2', 'heading 3': 'Heading3', 'heading 4': 'Heading4',
  'heading 5': 'Heading5', 'heading 6': 'Heading6', quote: 'Quote', 'list paragraph': 'ListParagraph'
}

async function commentsPart(pkg: OoxmlPackage): Promise<{ part: string; root: Element }> {
  let part = await partOfType(pkg, REL_TYPE.comments)
  if (!part) {
    part = 'word/comments.xml'
    pkg.setXml(part, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments xmlns:w="${NS.w}"/>`)
    await pkg.setContentType(part, COMMENTS_TYPE)
    await pkg.addRelationship(DOCUMENT_PART, REL_TYPE.comments, part)
  }
  return { part, root: (await pkg.xml(part))!.documentElement! }
}

async function addComment(pkg: OoxmlPackage, place: Place, find: string | undefined, text: string, rev: Revisions): Promise<void> {
  const doc = place.p.ownerDocument!
  const comments = await commentsPart(pkg)
  const id = String(Math.max(-1, ...elements(comments.root, 'comment').map((c) => Number(wAttr(c, 'id')))) + 1)
  const owner = comments.root.ownerDocument!
  comments.root.appendChild(
    el(
      owner,
      'w:comment',
      { 'w:id': id, 'w:author': rev.author, 'w:date': rev.date, 'w:initials': 'L' },
      ...cleanText(text).split('\n').map((line) => el(owner, 'w:p', {}, el(owner, 'w:r', {}, textElement(owner, line))))
    )
  )
  pkg.changed(comments.part)

  const start = el(doc, 'w:commentRangeStart', { 'w:id': id })
  const end = el(doc, 'w:commentRangeEnd', { 'w:id': id })
  const reference = el(doc, 'w:r', {}, el(doc, 'w:commentReference', { 'w:id': id }))
  const at = find ? occurrences(readParagraph(place.p).text, find)[0] : undefined
  const runs = at !== undefined ? runsBetween(place.p, at, at + find!.length) : []
  if (runs.length) {
    const last = runs[runs.length - 1]
    runs[0].parentNode!.insertBefore(start, runs[0])
    last.parentNode!.insertBefore(end, last.nextSibling)
  } else {
    const pPr = element(place.p, 'pPr')
    place.p.insertBefore(start, pPr ? pPr.nextSibling : place.p.firstChild)
    place.p.appendChild(end)
  }
  end.parentNode!.insertBefore(reference, end.nextSibling)
}

export async function editWord(
  pkg: OoxmlPackage,
  operations: WordOperation[],
  options: { tracked: boolean; pictures?: Map<string, Buffer> }
): Promise<WordEditResult> {
  if (!Array.isArray(operations) || operations.length === 0) throw new DocumentError('Give at least one operation.')
  const model = await readWord(pkg)
  const doc = model.document
  const rev = new Revisions(doc, options.tracked)
  const all = places(model)
  const diff: string[] = []
  const notes: string[] = []
  const targeted = new Set<Element>()
  const changedParts = new Set<string>()
  // The text of each replaced paragraph before the first change, for one diff line each.
  const replaced = new Map<Element, { label: string; before: string }>()
  // Untracked removals, made after every operation has found its place.
  const removals: Element[] = []
  // The last block added at each spot, so what is added there next follows it.
  const lastAt = new Map<Node, Node>()

  const touch = (place: Place): void => {
    targeted.add(place.p)
    changedParts.add(place.part)
  }
  const note = (place: Place): void => {
    if (!replaced.has(place.p)) replaced.set(place.p, { label: place.label, before: readParagraph(place.p).text })
    touch(place)
  }

  for (const [index, op] of operations.entries()) {
    try {
      switch (op.op) {
        case 'replace': {
          if (typeof op.find !== 'string' || !op.find || typeof op.with !== 'string') {
            throw new DocumentError('replace needs "find" and "with".')
          }
          const scope = op.paragraph !== undefined ? [onePlace(model, all, { paragraph: op.paragraph }, 'replace')] : all
          const matches = scope.flatMap((place) => occurrences(readParagraph(place.p).text, op.find).map((at) => ({ place, at })))
          if (matches.length === 0) throw new DocumentError(notFound(scope, op.find))
          if (matches.length > 1 && !op.all) {
            const where = [...new Set(matches.map((m) => m.place.label))].slice(0, 8).join(', ')
            throw new DocumentError(`"${op.find}" appears ${matches.length} times (${where}). Give the paragraph number, or set "all": true.`)
          }
          // Last first, so earlier offsets stay true.
          for (const { place, at } of [...matches].reverse()) {
            note(place)
            const current = readParagraph(place.p).text.slice(at, at + op.find.length)
            for (const hunk of wordHunks(current, matchQuotes(op.with, current, op.find)).reverse()) {
              replaceRange(place.p, at + hunk.from, at + hunk.to, hunk.text, rev)
            }
          }
          break
        }
        case 'set_cell': {
          const table = tableAt(model, op.table)
          const cell = table.rows[op.row - 1]?.cells[op.column - 1]
          if (!cell) throw new DocumentError(`T${op.table} has no row ${op.row}, column ${op.column}.`)
          if (typeof op.text !== 'string') throw new DocumentError('set_cell needs "text".')
          const label = `T${op.table} R${op.row} C${op.column}`
          const [first, ...rest] = cell.paragraphs
          note({ p: first, label, part: DOCUMENT_PART })
          const current = readParagraph(first).text
          for (const hunk of wordHunks(current, op.text).reverse()) replaceRange(first, hunk.from, hunk.to, hunk.text, rev)
          for (const extra of rest) {
            touch({ p: extra, label, part: DOCUMENT_PART })
            removeParagraph(extra, label, rev, notes, removals)
          }
          break
        }
        case 'insert': {
          if (typeof op.text !== 'string' || !op.text.trim()) throw new DocumentError('insert needs "text".')
          const body = model.body
          let reference: Node | null
          let parent: Element = body
          let anchor: ParagraphInfo | undefined
          let where: string
          if (op.after_table !== undefined) {
            const table = tableAt(model, op.after_table)
            parent = table.el.parentNode as Element
            reference = table.el.nextSibling
            where = `after T${op.after_table}`
          } else if (op.before !== undefined) {
            anchor = paragraphAt(model, op.before)
            parent = anchor.el.parentNode as Element
            reference = anchor.el
            where = `before P${op.before}`
          } else if (op.after !== undefined && op.after > 0) {
            anchor = paragraphAt(model, op.after)
            parent = anchor.el.parentNode as Element
            reference = anchor.el.nextSibling
            where = `after P${op.after}`
          } else if (op.after === 0) {
            reference = body.firstChild
            where = 'at the start'
          } else {
            reference = elements(body, 'sectPr').pop() ?? null
            where = 'at the end'
          }
          // Inserting after the same place again follows what was added there.
          const spot: Node | undefined =
            op.after_table !== undefined
              ? model.tables[op.after_table - 1].el
              : op.before === undefined && op.after !== undefined && op.after >= 0
                ? (anchor?.el ?? body)
                : undefined
          const tail = spot && lastAt.get(spot)
          if (tail) reference = tail.nextSibling
          const near = op.after ?? op.before ?? model.paragraphs.length
          const target = await blockTarget(pkg, {
            pictures: options.pictures ?? new Map(),
            lists: hasLists(op.text),
            base: bodyFormatting(model, near)
          })
          const list = anchor?.list
          if (list) {
            // New items join the list they are added to, numbered and styled alike.
            const { list: newList, style } = target
            target.list = (kind, fresh) => (kind === list.kind ? list.numId : newList(kind, fresh))
            target.style = (key) => (key === 'ListParagraph' && anchor!.styleId ? anchor!.styleId : style(key))
          }
          const blocks = markdownToBlocks(op.text, target)
          for (const block of blocks) {
            parent.insertBefore(block, reference)
            markInserted(block, rev)
            for (const p of block.localName === 'p' ? [block] : Array.from(block.getElementsByTagNameNS(NS.w, 'p'))) targeted.add(p)
          }
          if (spot && blocks.length) lastAt.set(spot, blocks[blocks.length - 1])
          changedParts.add(DOCUMENT_PART)
          for (const block of blocks) {
            const rows = block.localName === 'tbl' ? elements(block, 'tr') : [block]
            for (const row of rows) {
              const text = row.localName === 'tr'
                ? elements(row, 'tc').map((tc) => elements(tc, 'p').map((p) => readParagraph(p).text).join(' ')).join(' | ')
                : readParagraph(row).text
              if (text) diff.push(`+ (${where}) ${text}`)
            }
          }
          break
        }
        case 'delete': {
          const place = onePlace(model, all, op, 'delete')
          const text = readParagraph(place.p).text
          if (op.find) {
            const found = occurrences(text, op.find)
            const rest = found.length ? text.slice(0, found[0]) + text.slice(found[0] + op.find.length) : ''
            // Only the text asked for goes, unless nothing but punctuation would be left.
            if (/[\p{L}\p{N}]/u.test(rest)) {
              if (found.length > 1) throw new DocumentError(`"${op.find}" is in ${place.label} ${found.length} times. Give more of the text.`)
              const to = found[0] + op.find.length
              let from = found[0]
              if (text[from - 1] === ' ' && (to === text.length || /[\s.,;:!?]/.test(text[to]))) from--
              note(place)
              replaceRange(place.p, from, to, '', rev)
              break
            }
          }
          diff.push(`- ${place.label}: ${text}`)
          touch(place)
          removeParagraph(place.p, place.label, rev, notes, removals)
          break
        }
        case 'set_style': {
          const place = onePlace(model, all, op, 'set_style')
          if (typeof op.style !== 'string' || !op.style.trim()) throw new DocumentError('set_style needs "style".')
          const wanted = op.style.trim().toLowerCase()
          const existing = [...model.styles.values()].find(
            (s) => s.type === 'paragraph' && (s.name.toLowerCase() === wanted || s.id.toLowerCase() === wanted.replace(/\s/g, ''))
          )
          const alias = STYLE_ALIASES[wanted] ?? STYLE_ALIASES[wanted.replace(/^heading(\d)$/, 'heading $1')]
          let styleId = existing?.id
          if (!styleId && alias) styleId = (await blockTarget(pkg, { pictures: new Map(), lists: false })).style(alias)
          if (!styleId && wanted !== 'normal') {
            const names = [...model.styles.values()].filter((s) => s.type === 'paragraph').map((s) => s.name)
            throw new DocumentError(`This document has no paragraph style "${op.style}". It has: ${names.slice(0, 30).join(', ')}.`)
          }
          const pPr = properties(place.p, 'w:pPr')
          if (rev.tracked && !element(pPr, 'pPrChange')) {
            const old = el(doc, 'w:pPr')
            for (const child of elements(pPr)) {
              if (!['rPr', 'sectPr', 'pPrChange'].includes(child.localName!)) old.appendChild(child.cloneNode(true))
            }
            setInOrder(pPr, el(doc, 'w:pPrChange', rev.attributes(), old), PARAGRAPH_ORDER)
          }
          if (styleId && wanted !== 'normal') setInOrder(pPr, el(doc, 'w:pStyle', { 'w:val': styleId }), PARAGRAPH_ORDER)
          else for (const style of elements(pPr, 'pStyle')) pPr.removeChild(style)
          touch(place)
          diff.push(`~ ${place.label}: style "${op.style}" — ${readParagraph(place.p).text.slice(0, 80)}`)
          break
        }
        case 'comment': {
          if (typeof op.text !== 'string' || !op.text.trim()) throw new DocumentError('comment needs "text".')
          const place = onePlace(model, all, op, 'comment')
          await addComment(pkg, place, op.find, op.text, rev)
          touch(place)
          diff.push(`# comment on ${place.label}: ${op.text}`)
          break
        }
        case 'add_row': {
          const table = tableAt(model, op.table)
          if (!Array.isArray(op.cells)) throw new DocumentError('add_row needs "cells": a list of texts.')
          const rowNumber = op.after_row ?? table.rows.length
          const reference = table.rows[rowNumber - 1]
          if (!reference) throw new DocumentError(`T${op.table} has ${table.rows.length} rows.`)
          if (op.cells.length > reference.cells.length) {
            throw new DocumentError(`T${op.table} has ${reference.cells.length} columns, but ${op.cells.length} cells were given.`)
          }
          const row = reference.el.cloneNode(true) as Element
          dropIds(row)
          dropRevisionMarks(row)
          const trPr = element(row, 'trPr')
          if (trPr) for (const child of elements(trPr, 'tblHeader')) trPr.removeChild(child)
          elements(row, 'tc').forEach((tc, c) => {
            const template = elements(tc, 'p')[0] ?? (tc.appendChild(el(doc, 'w:p')) as Element)
            const rPr = copyRunProperties(liveRuns(template)[0])
            for (const block of elements(tc)) if (block.localName !== 'tcPr' && block !== template) tc.removeChild(block)
            for (const child of elements(template)) if (child.localName !== 'pPr') template.removeChild(child)
            const merge = element(element(tc, 'tcPr'), 'vMerge')
            if (merge) merge.parentNode!.removeChild(merge)
            const text = String(op.cells[c] ?? '')
            if (text) template.appendChild(textRun(doc, text, rPr))
            targeted.add(template)
          })
          const previous = lastAt.get(reference.el) ?? reference.el
          previous.parentNode!.insertBefore(row, previous.nextSibling)
          lastAt.set(reference.el, row)
          if (rev.tracked) {
            markRow(row, 'ins', rev)
            for (const tc of elements(row, 'tc')) {
              for (const p of elements(tc, 'p')) {
                for (const run of liveRuns(p)) {
                  const wrapper = el(doc, 'w:ins', rev.attributes())
                  p.insertBefore(wrapper, run)
                  wrapper.appendChild(run)
                }
                markParagraph(p, 'ins', rev)
              }
            }
          }
          changedParts.add(DOCUMENT_PART)
          diff.push(`+ T${op.table} (after R${rowNumber}): ${op.cells.join(' | ')}`)
          break
        }
        case 'delete_row': {
          const table = tableAt(model, op.table)
          const row = table.rows[op.row - 1]
          if (!row) throw new DocumentError(`T${op.table} has ${table.rows.length} rows.`)
          const text = row.cells.map((c) => c.paragraphs.map((p) => readParagraph(p).text).join(' ')).join(' | ')
          for (const cell of row.cells) for (const p of cell.paragraphs) targeted.add(p)
          assertWholeFields(row.cells.flatMap((c) => c.paragraphs), `T${op.table} R${op.row}`)
          if (rev.tracked) {
            markRow(row.el, 'del', rev)
            for (const cell of row.cells) {
              for (const p of cell.paragraphs) {
                deleteRuns(liveRuns(p), rev)
                markParagraph(p, 'del', rev)
              }
            }
          } else {
            removals.push(row.el)
          }
          changedParts.add(DOCUMENT_PART)
          diff.push(`- T${op.table} R${op.row}: ${text}`)
          break
        }
        default:
          throw new DocumentError(`Unknown operation "${(op as { op: unknown }).op}".`)
      }
    } catch (error) {
      if (error instanceof DocumentError && operations.length > 1) {
        throw new DocumentError(`Operation ${index + 1} (${op.op}): ${error.message} Nothing was changed.`)
      }
      throw error
    }
  }

  for (const [p, { label, before }] of replaced) {
    const after = readParagraph(p).text
    if (after !== before) diff.push(`- ${label}: ${before}`, `+ ${label}: ${after}`)
  }
  applyRemovals(removals)
  for (const part of changedParts) pkg.changed(part)

  const settings = await pkg.xml('word/settings.xml')
  const protection = settings?.documentElement ? element(settings.documentElement, 'documentProtection') : undefined
  if (protection && ['1', 'true', 'on'].includes(wAttr(protection, 'enforcement') ?? '')) {
    notes.push('The document is protected against editing; the copy keeps that protection.')
  }
  return { diff, notes, targeted, revisions: rev.created }
}
