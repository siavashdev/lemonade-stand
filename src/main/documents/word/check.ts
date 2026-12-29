// Independent checks on a saved Word document: what it reads like with every
// tracked change accepted or rejected.
import type { Element, Node } from '@xmldom/xmldom'
import { descendants, element, elements } from '../ooxml'
import { allParagraphs, readParagraph } from './model'

function unwrap(node: Element): void {
  const parent = node.parentNode!
  for (let child = node.firstChild; child; ) {
    const next: Node | null = child.nextSibling
    parent.insertBefore(child, node)
    child = next
  }
  parent.removeChild(node)
}

/**
 * Body paragraph texts, tables included, with revisions accepted or rejected.
 * With `only`, only the revisions it picks are resolved that way; all others are
 * accepted, which is how this edit's own changes are checked.
 */
export function resolvedText(body: Element, mode: 'accept' | 'reject', only?: (revision: Element) => boolean): string[] {
  const copy = body.cloneNode(true) as Element
  if (only) resolve(copy, mode, only)
  resolve(copy, only ? 'accept' : mode, () => true)
  return allParagraphs(copy).map((p) => readParagraph(p).text)
}

function resolve(copy: Element, mode: 'accept' | 'reject', picks: (revision: Element) => boolean): void {
  const dropped = mode === 'accept' ? ['del', 'moveFrom'] : ['ins', 'moveTo']
  const kept = mode === 'accept' ? ['ins', 'moveTo'] : ['del', 'moveFrom']
  const has = (parent: Element | undefined, names: string[]): boolean =>
    !!parent && elements(parent).some((e) => names.includes(e.localName!) && picks(e))
  // Which paragraphs disappear with their paragraph mark, before wrappers move.
  const vanishing = descendants(copy, 'p').filter((p) => has(element(element(p, 'pPr'), 'rPr'), dropped))

  for (const tr of descendants(copy, 'tr')) {
    if (has(element(tr, 'trPr'), dropped)) tr.parentNode!.removeChild(tr)
  }
  // Row and paragraph-mark markers have now had their effect.
  for (const name of [...dropped, ...kept]) {
    for (const marker of descendants(copy, name)) {
      const parent = marker.parentNode as Element
      if (['rPr', 'trPr'].includes(parent.localName!) && picks(marker)) parent.removeChild(marker)
    }
  }
  const wrappers = (name: string): Element[] =>
    descendants(copy, name).filter((e) => !['rPr', 'trPr'].includes((e.parentNode as Element).localName!) && picks(e))
  for (const name of dropped) for (const node of wrappers(name)) node.parentNode?.removeChild(node)
  for (const name of kept) {
    for (const node of wrappers(name)) {
      for (const text of descendants(node, 'delText')) {
        const t = text.ownerDocument!.createElementNS(text.namespaceURI, 'w:t')
        t.textContent = text.textContent
        text.parentNode!.replaceChild(t, text)
      }
      unwrap(node)
    }
  }
  for (const p of vanishing) {
    if (p.parentNode && !readParagraph(p).text && elements(p, 'r').length === 0) p.parentNode.removeChild(p)
  }
}
