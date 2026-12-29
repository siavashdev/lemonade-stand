// New Word documents from Markdown, in the house style or on your template.
import { DocumentError } from '../errors'
import { element, elements, OoxmlPackage } from '../ooxml'
import { hasLists, markdownToBlocks } from './blocks'
import { blankDocument, coreProperties } from './house'
import { DOCUMENT_PART } from './model'
import { blockTarget } from './resources'

/** The content type of a document, as opposed to a template. */
export const DOCUMENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'

/** A template's styles, headers, footers and page setup, with an empty body. */
async function fromTemplate(template: Buffer, name: string): Promise<OoxmlPackage> {
  const pkg = await OoxmlPackage.load(template, name)
  if (pkg.kind !== 'docx') throw new DocumentError('A Word template must be a .docx or .dotx file.')
  const body = element((await pkg.xml(DOCUMENT_PART))!.documentElement!, 'body')!
  const section = elements(body, 'sectPr').pop()
  for (const child of elements(body)) if (child !== section) body.removeChild(child)
  pkg.changed(DOCUMENT_PART)
  await pkg.setContentType(DOCUMENT_PART, DOCUMENT_TYPE)
  return pkg
}

export async function createWord(options: {
  title: string
  markdown: string
  template?: { data: Buffer; name: string }
  pictures?: Map<string, Buffer>
}): Promise<Buffer> {
  const pkg = options.template
    ? await fromTemplate(options.template.data, options.template.name)
    : await OoxmlPackage.load(await blankDocument(options.title), 'new.docx')
  if (options.template && pkg.has('docProps/core.xml')) pkg.setXml('docProps/core.xml', coreProperties(options.title))
  const target = await blockTarget(pkg, { pictures: options.pictures ?? new Map(), lists: hasLists(options.markdown) })
  const body = element(target.doc.documentElement!, 'body')!
  const section = elements(body, 'sectPr').pop() ?? null
  for (const block of markdownToBlocks(options.markdown, target)) body.insertBefore(block, section)
  pkg.changed(DOCUMENT_PART)
  return pkg.toBuffer()
}
