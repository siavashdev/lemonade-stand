// What generated blocks need from the document they go into: styles, lists,
// links and pictures, adding any the document does not have yet.
import type { Document, Element } from '@xmldom/xmldom'
import { element, elements, NS, OoxmlPackage, parseXml, REL_TYPE, wAttr } from '../ooxml'
import type { BlockTarget, Picture } from './blocks'
import { el } from './dom'
import { abstractNumXml, HOUSE_STYLES, PAGE } from './house'
import { DOCUMENT_PART, partOfType } from './model'

const NUMBERING_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'
const STYLES_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'
const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif' }

/** Width and height in pixels of a PNG, JPEG or GIF. */
export function imageSize(data: Buffer): { width: number; height: number; type: 'png' | 'jpg' | 'gif' } | null {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), type: 'png' }
  if (data.length > 10 && data.toString('latin1', 0, 3) === 'GIF') return { width: data.readUInt16LE(6), height: data.readUInt16LE(8), type: 'gif' }
  if (data.length > 4 && data.readUInt16BE(0) === 0xffd8) {
    let offset = 2
    while (offset + 9 < data.length && data[offset] === 0xff) {
      const marker = data[offset + 1]
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7), type: 'jpg' }
      }
      offset += 2 + data.readUInt16BE(offset + 2)
    }
  }
  return null
}

function textWidth(body: Element): number {
  const sectPr = elements(body, 'sectPr').pop()
  const size = element(sectPr, 'pgSz')
  const margins = element(sectPr, 'pgMar')
  const width = Number(wAttr(size, 'w')) - Number(wAttr(margins, 'left') ?? 1440) - Number(wAttr(margins, 'right') ?? 1440)
  return width > 1000 ? width : PAGE.letter.text
}

/** Parse an element written as XML, ready to add to `doc`. */
function fragment(doc: Document, xml: string): Element {
  const wrapped = `<root xmlns:w="${NS.w}" xmlns:r="${NS.r}">${xml}</root>`
  return doc.importNode(elements(parseXml(wrapped, 'fragment').documentElement!)[0], true) as Element
}

async function partFor(pkg: OoxmlPackage, type: string, part: string, contentType: string, root: string): Promise<{ part: string; doc: Document }> {
  const existing = await partOfType(pkg, type)
  if (existing) return { part: existing, doc: (await pkg.xml(existing))! }
  pkg.setXml(part, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${root} xmlns:w="${NS.w}"/>`)
  await pkg.setContentType(part, contentType)
  await pkg.addRelationship(DOCUMENT_PART, type, part)
  return { part, doc: (await pkg.xml(part))! }
}

export async function blockTarget(
  pkg: OoxmlPackage,
  options: { pictures: Map<string, Buffer>; lists: boolean; base?: BlockTarget['base'] }
): Promise<BlockTarget> {
  const doc = (await pkg.xml(DOCUMENT_PART))!
  const body = element(doc.documentElement!, 'body')!
  const styles = await partFor(pkg, REL_TYPE.styles, 'word/styles.xml', STYLES_TYPE, 'styles')
  // Only a document that gets a list needs a numbering part.
  const numbering = options.lists ? await partFor(pkg, REL_TYPE.numbering, 'word/numbering.xml', NUMBERING_TYPE, 'numbering') : undefined
  const relsPart = 'word/_rels/document.xml.rels'
  const rels = (await pkg.xml(relsPart))!

  const addRelationship = (type: string, target: string, external: boolean): string => {
    const used = new Set(elements(rels.documentElement!, 'Relationship').map((r) => r.getAttribute('Id')))
    let n = used.size + 1
    while (used.has(`rId${n}`)) n++
    const rel = rels.createElementNS(NS.rel, 'Relationship')
    rel.setAttribute('Id', `rId${n}`)
    rel.setAttribute('Type', type)
    rel.setAttribute('Target', target)
    if (external) rel.setAttribute('TargetMode', 'External')
    rels.documentElement!.appendChild(rel)
    pkg.changed(relsPart)
    return `rId${n}`
  }

  const loaded = new Map<string, Picture>()
  const width = textWidth(body)
  let pictureId = 1000 + doc.getElementsByTagNameNS('http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing', 'docPr').length
  for (const [source, data] of options.pictures) {
    const size = imageSize(data)
    if (!size || !size.width || !size.height) continue
    pictureId++
    const name = `media/lemonade-${pictureId}.${size.type}`
    pkg.setBytes(`word/${name}`, data)
    await pkg.addDefaultContentType(size.type, IMAGE_TYPES[size.type])
    const emu = Math.min(size.width * 9525, width * 635)
    loaded.set(source, {
      rId: addRelationship(REL_TYPE.image, name, false),
      width: Math.round(emu),
      height: Math.round((emu * size.height) / size.width),
      id: pictureId
    })
  }

  const style = (key: string): string => {
    const root = styles.doc.documentElement!
    const house = HOUSE_STYLES[key]
    const all = elements(root, 'style')
    const byName = all.find((s) => wAttr(element(s, 'name'), 'val')?.toLowerCase() === house.name.toLowerCase())
    const found = byName ?? all.find((s) => wAttr(s, 'styleId') === key)
    if (found) return wAttr(found, 'styleId')!
    root.appendChild(fragment(styles.doc, house.xml))
    pkg.changed(styles.part)
    return key
  }

  const fresh = new Set<string>()
  const list = (kind: 'bullet' | 'number', restart: boolean): string => {
    const { part, doc: numberingDoc } = numbering!
    const root = numberingDoc.documentElement!
    const abstracts = elements(root, 'abstractNum')
    const nums = elements(root, 'num')
    // Schema order: definitions, then nums, then an optional cleanup marker.
    const end = element(root, 'numIdMacAtCleanup') ?? null
    // Bulleted lists can share a definition no style is tied to. A numbered list gets its
    // own: reusing one could take over the heading or clause numbering.
    const shared = kind === 'bullet'
      ? abstracts.find((def) => {
          const levels = elements(def, 'lvl')
          const top = levels.find((l) => wAttr(l, 'ilvl') === '0')
          return wAttr(element(top, 'numFmt'), 'val') === 'bullet' && !levels.some((l) => element(l, 'pStyle'))
        })
      : undefined
    if (shared && !restart) {
      const reuse = nums.find(
        (n) => wAttr(element(n, 'abstractNumId'), 'val') === wAttr(shared, 'abstractNumId') && !element(n, 'lvlOverride') && !fresh.has(wAttr(n, 'numId')!)
      )
      if (reuse) return wAttr(reuse, 'numId')!
    }
    let abstractId = shared ? wAttr(shared, 'abstractNumId')! : ''
    if (!abstractId) {
      const next = Math.max(-1, ...abstracts.map((a) => Number(wAttr(a, 'abstractNumId')))) + 1
      abstractId = String(next)
      // Every abstractNum has to come before the first num.
      root.insertBefore(fragment(numberingDoc, abstractNumXml(next, kind)), nums[0] ?? end)
    }
    const numId = String(Math.max(0, ...nums.map((n) => Number(wAttr(n, 'numId')))) + 1)
    const num = el(numberingDoc, 'w:num', { 'w:numId': numId }, el(numberingDoc, 'w:abstractNumId', { 'w:val': abstractId }))
    if (kind === 'number') {
      num.appendChild(el(numberingDoc, 'w:lvlOverride', { 'w:ilvl': 0 }, el(numberingDoc, 'w:startOverride', { 'w:val': 1 })))
    }
    root.insertBefore(num, end)
    pkg.changed(part)
    fresh.add(numId)
    return numId
  }

  return {
    doc,
    style,
    list,
    link: (url) => addRelationship(REL_TYPE.hyperlink, url, true),
    pictures: loaded,
    base: options.base,
    width
  }
}
