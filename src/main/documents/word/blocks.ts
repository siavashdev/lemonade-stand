// Markdown to Word paragraphs and tables. Used for new documents and for text
// inserted into existing ones, so both look the same.
import type { Document, Element } from '@xmldom/xmldom'
import { marked, type Token, type Tokens } from 'marked'
import { el, PARAGRAPH_ORDER, properties, RUN_ORDER, setInOrder, textNodes } from './dom'

export interface Picture {
  rId: string
  /** Size in EMU. */
  width: number
  height: number
  id: number
}

export interface BlockTarget {
  doc: Document
  /** The id of a house style, adding it to the document when missing. */
  style(key: string): string
  /** A list's numId; `fresh` starts numbering again at 1. */
  list(kind: 'bullet' | 'number', fresh: boolean): string
  /** A relationship id for an external link. */
  link(url: string): string
  /** Pictures that could be loaded, by the source written in the Markdown. */
  pictures: Map<string, Picture>
  /** Formatting copied onto plain paragraphs, for inserts into an existing document. */
  base?: { pPr?: Element; rPr?: Element }
  /** Width of the text column in twentieths of a point. */
  width: number
}

interface Format {
  bold?: boolean
  italic?: boolean
  strike?: boolean
  code?: boolean
  link?: boolean
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', mdash: '—', ndash: '–', hellip: '…' }

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? match
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
  })
}

function runProperties(target: BlockTarget, format: Format): Element {
  const { doc } = target
  const rPr = (target.base?.rPr?.cloneNode(true) as Element | undefined) ?? el(doc, 'w:rPr')
  if (format.link) setInOrder(rPr, el(doc, 'w:rStyle', { 'w:val': target.style('Hyperlink') }), RUN_ORDER)
  if (format.code) setInOrder(rPr, el(doc, 'w:rFonts', { 'w:ascii': 'Consolas', 'w:hAnsi': 'Consolas', 'w:cs': 'Consolas' }), RUN_ORDER)
  if (format.bold) setInOrder(rPr, el(doc, 'w:b'), RUN_ORDER)
  if (format.italic) setInOrder(rPr, el(doc, 'w:i'), RUN_ORDER)
  if (format.strike) setInOrder(rPr, el(doc, 'w:strike'), RUN_ORDER)
  return rPr
}

export function run(target: BlockTarget, text: string, format: Format = {}): Element {
  const rPr = runProperties(target, format)
  const r = el(target.doc, 'w:r')
  if (rPr.firstChild) r.appendChild(rPr)
  for (const node of textNodes(target.doc, text)) r.appendChild(node)
  return r
}

function picture(target: BlockTarget, source: Picture, alt: string): Element {
  const { doc } = target
  const extent = { cx: source.width, cy: source.height }
  const graphic = el(
    doc,
    'a:graphic',
    {},
    el(
      doc,
      'a:graphicData',
      { uri: 'http://schemas.openxmlformats.org/drawingml/2006/picture' },
      el(
        doc,
        'pic:pic',
        {},
        el(doc, 'pic:nvPicPr', {}, el(doc, 'pic:cNvPr', { id: source.id, name: `Picture ${source.id}` }), el(doc, 'pic:cNvPicPr')),
        el(doc, 'pic:blipFill', {}, el(doc, 'a:blip', { 'r:embed': source.rId }), el(doc, 'a:stretch', {}, el(doc, 'a:fillRect'))),
        el(
          doc,
          'pic:spPr',
          {},
          el(doc, 'a:xfrm', {}, el(doc, 'a:off', { x: 0, y: 0 }), el(doc, 'a:ext', extent)),
          el(doc, 'a:prstGeom', { prst: 'rect' }, el(doc, 'a:avLst'))
        )
      )
    )
  )
  const inline = el(
    doc,
    'wp:inline',
    { distT: 0, distB: 0, distL: 0, distR: 0 },
    el(doc, 'wp:extent', extent),
    el(doc, 'wp:docPr', { id: source.id, name: `Picture ${source.id}`, descr: alt }),
    el(doc, 'wp:cNvGraphicFramePr'),
    graphic
  )
  return el(doc, 'w:r', {}, el(doc, 'w:drawing', {}, inline))
}

/** Runs and hyperlinks for inline Markdown. */
export function inlineNodes(tokens: Token[], target: BlockTarget, format: Format = {}): Element[] {
  const out: Element[] = []
  for (const token of tokens) {
    switch (token.type) {
      case 'strong':
        out.push(...inlineNodes(token.tokens ?? [], target, { ...format, bold: true }))
        break
      case 'em':
        out.push(...inlineNodes(token.tokens ?? [], target, { ...format, italic: true }))
        break
      case 'del':
        out.push(...inlineNodes(token.tokens ?? [], target, { ...format, strike: true }))
        break
      case 'codespan':
        out.push(run(target, decodeEntities(token.text), { ...format, code: true }))
        break
      case 'br':
        out.push(el(target.doc, 'w:r', {}, el(target.doc, 'w:br')))
        break
      case 'link': {
        const href = decodeEntities(token.href)
        const inner = inlineNodes(token.tokens ?? [], target, /^(https?|mailto):/i.test(href) ? { ...format, link: true } : format)
        if (/^(https?|mailto):/i.test(href)) out.push(el(target.doc, 'w:hyperlink', { 'r:id': target.link(href) }, ...inner))
        else out.push(...inner)
        break
      }
      case 'image': {
        const found = target.pictures.get(token.href)
        if (found) out.push(picture(target, found, decodeEntities(token.text)))
        else out.push(run(target, `[image: ${decodeEntities(token.text || token.href)}]`, format))
        break
      }
      case 'html':
        if (/^<br\s*\/?>$/i.test(token.raw.trim())) out.push(el(target.doc, 'w:r', {}, el(target.doc, 'w:br')))
        break
      case 'checkbox':
        break
      default: {
        const nested = (token as Tokens.Text).tokens
        if (nested) out.push(...inlineNodes(nested, target, format))
        else {
          const text = 'text' in token ? String(token.text) : token.raw
          if (text) out.push(run(target, decodeEntities(text).replace(/\n/g, ' '), format))
        }
      }
    }
  }
  return out
}

interface ParagraphOptions {
  style?: string
  numbering?: { numId: string; level: number }
  indent?: number
  align?: 'left' | 'center' | 'right'
}

export function paragraph(target: BlockTarget, content: Element[], options: ParagraphOptions = {}): Element {
  const { doc } = target
  const plain = !options.style && !options.numbering
  const pPr = (plain ? (target.base?.pPr?.cloneNode(true) as Element | undefined) : undefined) ?? el(doc, 'w:pPr')
  if (options.style) setInOrder(pPr, el(doc, 'w:pStyle', { 'w:val': options.style }), PARAGRAPH_ORDER)
  if (options.numbering) {
    const { numId, level } = options.numbering
    setInOrder(pPr, el(doc, 'w:numPr', {}, el(doc, 'w:ilvl', { 'w:val': level }), el(doc, 'w:numId', { 'w:val': numId })), PARAGRAPH_ORDER)
  }
  if (options.indent !== undefined) setInOrder(pPr, el(doc, 'w:ind', { 'w:left': options.indent }), PARAGRAPH_ORDER)
  if (options.align && options.align !== 'left') setInOrder(pPr, el(doc, 'w:jc', { 'w:val': options.align }), PARAGRAPH_ORDER)
  const p = el(doc, 'w:p', {}, ...content)
  if (pPr.firstChild) p.insertBefore(pPr, p.firstChild)
  return p
}

function plainText(tokens: Token[]): string {
  return tokens.map((t) => ('tokens' in t && t.tokens ? plainText(t.tokens) : 'text' in t ? String(t.text) : '')).join('')
}

function table(target: BlockTarget, token: Tokens.Table): Element {
  const { doc } = target
  const rows = [token.header, ...token.rows]
  const lengths = token.header.map((_, c) =>
    Math.min(40, Math.max(5, ...rows.map((row) => plainText(row[c]?.tokens ?? []).length)))
  )
  const total = lengths.reduce((a, b) => a + b, 0)
  const widths = lengths.map((n) => Math.floor((target.width * n) / total))
  const tbl = el(
    doc,
    'w:tbl',
    {},
    el(
      doc,
      'w:tblPr',
      {},
      el(doc, 'w:tblStyle', { 'w:val': target.style('TableGrid') }),
      el(doc, 'w:tblW', { 'w:w': target.width, 'w:type': 'dxa' }),
      el(doc, 'w:tblLook', { 'w:val': '04A0', 'w:firstRow': 1, 'w:lastRow': 0, 'w:firstColumn': 0, 'w:lastColumn': 0, 'w:noHBand': 0, 'w:noVBand': 1 })
    ),
    el(doc, 'w:tblGrid', {}, ...widths.map((w) => el(doc, 'w:gridCol', { 'w:w': w })))
  )
  rows.forEach((row, r) => {
    const tr = el(doc, 'w:tr')
    if (r === 0) tr.appendChild(el(doc, 'w:trPr', {}, el(doc, 'w:tblHeader')))
    row.forEach((cell, c) => {
      const tcPr = el(doc, 'w:tcPr', {}, el(doc, 'w:tcW', { 'w:w': widths[c] ?? 0, 'w:type': 'dxa' }))
      if (r === 0) tcPr.appendChild(el(doc, 'w:shd', { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': 'D9E2F3' }))
      const content = inlineNodes(cell.tokens, target, r === 0 ? { bold: true } : {})
      tr.appendChild(el(doc, 'w:tc', {}, tcPr, paragraph(target, content, { align: token.align[c] ?? undefined })))
    })
    tbl.appendChild(tr)
  })
  return tbl
}

function list(target: BlockTarget, token: Tokens.List, level: number, numbers: { number?: string }): Element[] {
  const out: Element[] = []
  const kind = token.ordered ? 'number' : 'bullet'
  // Each ordered list restarts; nested levels of the same list restart by themselves.
  const numId = kind === 'number' ? (numbers.number ??= target.list('number', true)) : target.list('bullet', false)
  for (const item of token.items) {
    let first = true
    const prefix = item.task ? (item.checked ? '☒ ' : '☐ ') : ''
    for (const child of item.tokens) {
      if (child.type === 'list') {
        out.push(...list(target, child as Tokens.List, Math.min(level + 1, 8), numbers))
        continue
      }
      if (child.type === 'space' || child.type === 'checkbox') continue
      if (child.type === 'text' || child.type === 'paragraph') {
        const content = inlineNodes((child as Tokens.Text).tokens ?? [child], target)
        if (first && prefix) content.unshift(run(target, prefix))
        out.push(
          paragraph(target, content, first
            ? { style: target.style('ListParagraph'), numbering: { numId, level } }
            : { style: target.style('ListParagraph'), indent: 720 * (level + 1) })
        )
        first = false
        continue
      }
      out.push(...blocks([child], target))
    }
  }
  return out
}

function blocks(tokens: Token[], target: BlockTarget): Element[] {
  const out: Element[] = []
  for (const token of tokens) {
    switch (token.type) {
      case 'heading':
        out.push(paragraph(target, inlineNodes(token.tokens ?? [], target), { style: target.style(`Heading${token.depth}`) }))
        break
      case 'paragraph':
      case 'text':
        out.push(paragraph(target, inlineNodes((token as Tokens.Paragraph).tokens ?? [token], target)))
        break
      case 'list':
        out.push(...list(target, token as Tokens.List, 0, {}))
        break
      case 'code':
        for (const line of String(token.text).split('\n')) {
          out.push(paragraph(target, [run(target, line)], { style: target.style('CodeBlock') }))
        }
        break
      case 'blockquote': {
        const quote = target.style('Quote')
        for (const block of blocks(token.tokens ?? [], target)) {
          if (block.localName === 'p') setInOrder(properties(block, 'w:pPr'), el(target.doc, 'w:pStyle', { 'w:val': quote }), PARAGRAPH_ORDER)
          out.push(block)
        }
        break
      }
      case 'table':
        out.push(table(target, token as Tokens.Table))
        break
      case 'hr': {
        const p = paragraph(target, [])
        setInOrder(
          properties(p, 'w:pPr'),
          el(target.doc, 'w:pBdr', {}, el(target.doc, 'w:bottom', { 'w:val': 'single', 'w:sz': 6, 'w:space': 1, 'w:color': 'BFBFBF' })),
          PARAGRAPH_ORDER
        )
        out.push(p)
        break
      }
      case 'html': {
        const text = decodeEntities(String(token.raw).replace(/<[^>]*>/g, '')).trim()
        if (text) out.push(paragraph(target, [run(target, text.replace(/\s*\n\s*/g, ' '))]))
        break
      }
    }
  }
  return out
}

export function hasLists(markdown: string): boolean {
  let found = false
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type === 'list') found = true
  })
  return found
}

/** Every picture source in the Markdown, so they can be loaded before rendering. */
export function pictureSources(markdown: string): string[] {
  const found = new Set<string>()
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type === 'image') found.add(token.href)
  })
  return [...found]
}

export function markdownToBlocks(markdown: string, target: BlockTarget): Element[] {
  const out = blocks(marked.lexer(markdown), target)
  // Word needs a paragraph between two tables, and after a table that ends a part.
  const spaced: Element[] = []
  out.forEach((block, i) => {
    spaced.push(block)
    if (block.localName === 'tbl' && (i === out.length - 1 || out[i + 1].localName === 'tbl')) {
      spaced.push(paragraph(target, []))
    }
  })
  return spaced
}
