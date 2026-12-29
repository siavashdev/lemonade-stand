import { readFile } from 'node:fs/promises'
import { basename, posix } from 'node:path'
import { DOMParser, XMLSerializer, type Document, type Element, type Node } from '@xmldom/xmldom'
import JSZip from 'jszip'
import { DocumentError } from './errors'

export const NS = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  s: 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  ct: 'http://schemas.openxmlformats.org/package/2006/content-types',
  rel: 'http://schemas.openxmlformats.org/package/2006/relationships',
  xml: 'http://www.w3.org/XML/1998/namespace'
} as const

export const REL_TYPE = {
  officeDocument: `${NS.r}/officeDocument`,
  comments: `${NS.r}/comments`,
  footnotes: `${NS.r}/footnotes`,
  header: `${NS.r}/header`,
  footer: `${NS.r}/footer`,
  numbering: `${NS.r}/numbering`,
  styles: `${NS.r}/styles`,
  hyperlink: `${NS.r}/hyperlink`,
  image: `${NS.r}/image`,
  worksheet: `${NS.r}/worksheet`,
  sharedStrings: `${NS.r}/sharedStrings`,
  table: `${NS.r}/table`,
  drawing: `${NS.r}/drawing`
} as const

export type OfficeKind = 'docx' | 'xlsx'

export const MAX_FILE_BYTES = 100 * 1024 * 1024
const MAX_UNPACKED_BYTES = 600 * 1024 * 1024
const MAX_ENTRIES = 20_000

export function kindOf(path: string): OfficeKind | null {
  if (/\.(docx|dotx)$/i.test(path)) return 'docx'
  if (/\.xlsx$/i.test(path)) return 'xlsx'
  return null
}

/** Sum of the sizes a zip's directory declares, so a "zip bomb" is refused unopened. */
function declaredSize(data: Buffer): { entries: number; bytes: number } {
  const huge = { entries: Infinity, bytes: Infinity }
  let end = -1
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      end = i
      break
    }
  }
  if (end < 0) return huge
  const entries = data.readUInt16LE(end + 10)
  let offset = data.readUInt32LE(end + 16)
  if (entries === 0xffff || offset === 0xffffffff) return huge
  let bytes = 0
  for (let n = 0; n < entries; n++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) return huge
    bytes += data.readUInt32LE(offset + 24)
    offset += 46 + data.readUInt16LE(offset + 28) + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32)
  }
  return { entries, bytes }
}

/** Refuse what cannot be opened safely or meaningfully, saying why. */
export function checkContainer(data: Buffer, name: string): void {
  if (data.length > MAX_FILE_BYTES) {
    throw new DocumentError(`${name} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB, which is too large to work on.`)
  }
  if (data.length >= 4 && data.readUInt32BE(0) === 0xd0cf11e0) {
    throw new DocumentError(`${name} is password-protected, or in the old .doc/.xls format. Save it as .docx/.xlsx without a password first.`)
  }
  if (data.length < 4 || data.readUInt32BE(0) !== 0x504b0304) {
    throw new DocumentError(`${name} is not a Word or Excel file (it may be a web page or another format saved with that name).`)
  }
  const size = declaredSize(data)
  if (size.entries > MAX_ENTRIES || size.bytes > MAX_UNPACKED_BYTES) {
    throw new DocumentError(`${name} unpacks to more data than is safe to open.`)
  }
}

export function decodeXml(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString('utf16le')
  if (data[0] === 0xfe && data[1] === 0xff) return Buffer.from(data.subarray(2)).swap16().toString('utf16le')
  return data.toString('utf8').replace(/^\uFEFF/, '')
}

export function parseXml(text: string, name: string): Document {
  // Office parts never have a DTD; refusing one rules out entity-expansion attacks.
  if (text.includes('<!DOCTYPE')) throw new DocumentError(`${name} contains a document type declaration and was not opened.`)
  return new DOMParser({
    onError: (level, message) => {
      if (level !== 'warning') throw new DocumentError(`${name} contains invalid XML: ${message}`)
    }
  }).parseFromString(text, 'application/xml')
}

export function serializeXml(doc: Document): string {
  return new XMLSerializer().serializeToString(doc).replace(/^<\?xml([^?]*?)encoding="utf-16"/i, '<?xml$1encoding="UTF-8"')
}

/** Element children, optionally only those with this local name. */
export function elements(node: Node, localName?: string): Element[] {
  const out: Element[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && (!localName || (child as Element).localName === localName)) out.push(child as Element)
  }
  return out
}

export function element(node: Node | undefined, localName: string): Element | undefined {
  return node ? elements(node, localName)[0] : undefined
}

/** Every descendant element with this local name, in document order. */
export function descendants(node: Node, localName: string): Element[] {
  const out: Element[] = []
  const walk = (parent: Node): void => {
    for (const child of elements(parent)) {
      if (child.localName === localName) out.push(child)
      walk(child)
    }
  }
  walk(node)
  return out
}

export function wAttr(el: Element | undefined, name: string): string | null {
  if (!el) return null
  return el.getAttributeNS(NS.w, name) || el.getAttribute(`w:${name}`) || null
}

export interface Relationship {
  id: string
  type: string
  /** A part path for internal targets, the URL for external ones. */
  target: string
  external: boolean
}

function relsPath(part: string): string {
  return part ? posix.join(posix.dirname(part), '_rels', `${posix.basename(part)}.rels`) : '_rels/.rels'
}

/**
 * A .docx or .xlsx package. Only parts that are changed are rewritten; every other
 * part keeps its original bytes.
 */
export class OoxmlPackage {
  private readonly docs = new Map<string, Document>()
  private readonly dirty = new Set<string>()

  private constructor(
    private readonly zip: JSZip,
    readonly kind: OfficeKind,
    readonly name: string
  ) {}

  static async open(path: string): Promise<OoxmlPackage> {
    return OoxmlPackage.load(await readFile(path), basename(path))
  }

  static async load(data: Buffer, name: string): Promise<OoxmlPackage> {
    checkContainer(data, name)
    let zip: JSZip
    try {
      zip = await JSZip.loadAsync(data)
    } catch {
      throw new DocumentError(`${name} is damaged and cannot be opened.`)
    }
    const kind = zip.file('word/document.xml') ? 'docx' : zip.file('xl/workbook.xml') ? 'xlsx' : null
    if (!kind) throw new DocumentError(`${name} is not a Word or Excel file.`)
    const pkg = new OoxmlPackage(zip, kind, name)
    const main = await pkg.xml(kind === 'docx' ? 'word/document.xml' : 'xl/workbook.xml')
    if (main?.documentElement?.namespaceURI?.startsWith('http://purl.oclc.org/')) {
      throw new DocumentError(`${name} is in the "Strict Open XML" format. Save it as a normal .docx/.xlsx first.`)
    }
    return pkg
  }

  names(): string[] {
    return Object.values(this.zip.files).filter((f) => !f.dir).map((f) => f.name)
  }

  has(part: string): boolean {
    return !!this.zip.file(part)
  }

  async bytes(part: string): Promise<Buffer | undefined> {
    return this.zip.file(part)?.async('nodebuffer')
  }

  /** The parsed part. Call `changed` after editing it. */
  async xml(part: string): Promise<Document | undefined> {
    const cached = this.docs.get(part)
    if (cached) return cached
    const data = await this.bytes(part)
    if (!data) return undefined
    const doc = parseXml(decodeXml(data), `${this.name}/${part}`)
    this.docs.set(part, doc)
    return doc
  }

  changed(part: string): void {
    this.dirty.add(part)
  }

  setXml(part: string, xml: string): void {
    this.docs.delete(part)
    this.dirty.delete(part)
    this.zip.file(part, xml)
  }

  setBytes(part: string, data: Buffer): void {
    this.docs.delete(part)
    this.dirty.delete(part)
    this.zip.file(part, data)
  }

  remove(part: string): void {
    this.docs.delete(part)
    this.dirty.delete(part)
    this.zip.remove(part)
  }

  async toBuffer(): Promise<Buffer> {
    for (const part of this.dirty) {
      const doc = this.docs.get(part)
      if (doc) this.zip.file(part, serializeXml(doc))
    }
    this.dirty.clear()
    return this.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } })
  }

  async relationships(part: string): Promise<Relationship[]> {
    const doc = await this.xml(relsPath(part))
    if (!doc?.documentElement) return []
    return elements(doc.documentElement, 'Relationship').map((rel) => {
      const external = rel.getAttribute('TargetMode') === 'External'
      const target = rel.getAttribute('Target') ?? ''
      const resolved = external
        ? target
        : target.startsWith('/')
          ? target.slice(1)
          : posix.normalize(posix.join(part ? posix.dirname(part) : '', target))
      return { id: rel.getAttribute('Id') ?? '', type: rel.getAttribute('Type') ?? '', target: resolved, external }
    })
  }

  async addRelationship(part: string, type: string, target: string, external = false): Promise<string> {
    const path = relsPath(part)
    if (!this.has(path)) {
      this.setXml(path, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS.rel}"/>`)
    }
    const doc = (await this.xml(path))!
    const used = new Set(elements(doc.documentElement!, 'Relationship').map((r) => r.getAttribute('Id')))
    let n = used.size + 1
    while (used.has(`rId${n}`)) n++
    const rel = doc.createElementNS(NS.rel, 'Relationship')
    rel.setAttribute('Id', `rId${n}`)
    rel.setAttribute('Type', type)
    rel.setAttribute('Target', external ? target : posix.relative(part ? posix.dirname(part) : '.', target))
    if (external) rel.setAttribute('TargetMode', 'External')
    doc.documentElement!.appendChild(rel)
    this.changed(path)
    return `rId${n}`
  }

  async setContentType(part: string, contentType: string): Promise<void> {
    const doc = (await this.xml('[Content_Types].xml'))!
    const root = doc.documentElement!
    let override = elements(root, 'Override').find((o) => o.getAttribute('PartName') === `/${part}`)
    if (!override) {
      override = doc.createElementNS(NS.ct, 'Override')
      override.setAttribute('PartName', `/${part}`)
      root.appendChild(override)
    }
    override.setAttribute('ContentType', contentType)
    this.changed('[Content_Types].xml')
  }

  async addDefaultContentType(extension: string, contentType: string): Promise<void> {
    const doc = (await this.xml('[Content_Types].xml'))!
    const root = doc.documentElement!
    if (elements(root, 'Default').some((d) => d.getAttribute('Extension')?.toLowerCase() === extension)) return
    const node = doc.createElementNS(NS.ct, 'Default')
    node.setAttribute('Extension', extension)
    node.setAttribute('ContentType', contentType)
    root.insertBefore(node, root.firstChild)
    this.changed('[Content_Types].xml')
  }

  async removeContentType(part: string): Promise<void> {
    const doc = await this.xml('[Content_Types].xml')
    if (!doc?.documentElement) return
    for (const override of elements(doc.documentElement, 'Override')) {
      if (override.getAttribute('PartName') === `/${part}`) {
        doc.documentElement.removeChild(override)
        this.changed('[Content_Types].xml')
      }
    }
  }
}
