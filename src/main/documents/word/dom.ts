// Small helpers for building OOXML elements in the schema's order.
import type { Document, Element, Node } from '@xmldom/xmldom'
import { elements, NS } from '../ooxml'

const PREFIXES: Record<string, string> = {
  w: NS.w,
  r: NS.r,
  xml: NS.xml,
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture'
}

export function el(
  doc: Document,
  tag: string,
  attributes: Record<string, string | number> = {},
  ...children: Array<Element | string | undefined>
): Element {
  const [prefix] = tag.split(':')
  const node = doc.createElementNS(PREFIXES[prefix], tag)
  for (const [name, value] of Object.entries(attributes)) {
    const colon = name.indexOf(':')
    if (colon > 0) node.setAttributeNS(PREFIXES[name.slice(0, colon)], name, String(value))
    else node.setAttribute(name, String(value))
  }
  for (const child of children) {
    if (child === undefined) continue
    node.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child)
  }
  return node
}

/** Text that XML cannot carry, which models sometimes send. */
export function cleanText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\uFFFE\uFFFF]/g, '')
}

/** A w:t (or w:delText) that keeps its spaces. */
export function textElement(doc: Document, text: string, tag: 'w:t' | 'w:delText' = 'w:t'): Element {
  return el(doc, tag, { 'xml:space': 'preserve' }, cleanText(text))
}

/** The w:r children for plain text: tabs and line breaks become elements. */
export function textNodes(doc: Document, text: string): Element[] {
  return cleanText(text)
    .split(/(\t|\n)/)
    .filter(Boolean)
    .map((part) => (part === '\t' ? el(doc, 'w:tab') : part === '\n' ? el(doc, 'w:br') : textElement(doc, part)))
}

export const RUN_ORDER = [
  'rStyle', 'rFonts', 'b', 'bCs', 'i', 'iCs', 'caps', 'smallCaps', 'strike', 'dstrike', 'outline', 'shadow', 'emboss',
  'imprint', 'noProof', 'snapToGrid', 'vanish', 'webHidden', 'color', 'spacing', 'w', 'kern', 'position', 'sz', 'szCs',
  'highlight', 'u', 'effect', 'bdr', 'shd', 'fitText', 'vertAlign', 'rtl', 'cs', 'em', 'lang', 'eastAsianLayout',
  'specVanish', 'oMath', 'rPrChange'
]

export const PARAGRAPH_ORDER = [
  'pStyle', 'keepNext', 'keepLines', 'pageBreakBefore', 'framePr', 'widowControl', 'numPr', 'suppressLineNumbers',
  'pBdr', 'shd', 'tabs', 'suppressAutoHyphens', 'kinsoku', 'wordWrap', 'overflowPunct', 'topLinePunct',
  'autoSpaceDE', 'autoSpaceDN', 'bidi', 'adjustRightInd', 'snapToGrid', 'spacing', 'ind', 'contextualSpacing',
  'mirrorIndents', 'suppressOverlap', 'jc', 'textDirection', 'textAlignment', 'textboxTightWrap', 'outlineLvl',
  'divId', 'cnfStyle', 'rPr', 'sectPr', 'pPrChange'
]

/** Put `child` where the schema wants it, replacing any element of the same name. */
export function setInOrder(parent: Element, child: Element, order: string[]): Element {
  for (const old of elements(parent, child.localName!)) parent.removeChild(old)
  const rank = order.indexOf(child.localName!)
  const next = elements(parent).find((e) => order.indexOf(e.localName!) > rank)
  parent.insertBefore(child, (next ?? null) as Node | null)
  return child
}

/** The element's w:pPr / w:rPr, created first in place when missing. */
export function properties(parent: Element, tag: 'w:pPr' | 'w:rPr'): Element {
  const local = tag.slice(2)
  const existing = elements(parent, local)[0]
  if (existing) return existing
  const created = el(parent.ownerDocument!, tag)
  if (local === 'rPr' && parent.localName === 'pPr') return setInOrder(parent, created, PARAGRAPH_ORDER)
  parent.insertBefore(created, parent.firstChild)
  return created
}
