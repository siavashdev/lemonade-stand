// The engine records its name and a timestamp in the files it saves. Remove what it
// added, so documents carry only your app's and your own details.
import type { Element } from '@xmldom/xmldom'
import { elements, OoxmlPackage } from './ooxml'
import { coreProperties } from './word/house'

export const CUSTOM_PROPERTIES = 'docProps/custom.xml'
const CUSTOM = CUSTOM_PROPERTIES

const isStamp = (property: Element): boolean => property.getAttribute('name')?.startsWith('OfficeCLI.') ?? false

/** Whether a file's custom properties are only the engine's stamps. */
export async function onlyStamps(pkg: OoxmlPackage): Promise<boolean> {
  const custom = (await pkg.xml(CUSTOM))?.documentElement
  return !!custom && elements(custom, 'property').every(isStamp)
}

/** `created` is the title of a new file, whose properties are all the engine's. */
export async function removeEngineStamps(data: Buffer, name: string, created?: string): Promise<Buffer> {
  const pkg = await OoxmlPackage.load(data, name)
  const custom = (await pkg.xml(CUSTOM))?.documentElement
  if (custom) {
    const ours = elements(custom, 'property').filter(isStamp)
    for (const property of ours) custom.removeChild(property)
    const rest = elements(custom, 'property')
    if (ours.length && !rest.length) {
      pkg.remove(CUSTOM)
      await pkg.removeContentType(CUSTOM)
      const rels = (await pkg.xml('_rels/.rels'))!.documentElement!
      for (const rel of elements(rels, 'Relationship')) {
        if (rel.getAttribute('Target')?.replace(/^\//, '') === CUSTOM) rels.removeChild(rel)
      }
      pkg.changed('_rels/.rels')
    } else if (ours.length) {
      // Property ids must stay consecutive from 2.
      rest.forEach((p, i) => p.setAttribute('pid', String(i + 2)))
      pkg.changed(CUSTOM)
    }
  }
  if (created !== undefined) {
    if (pkg.has('docProps/core.xml')) pkg.setXml('docProps/core.xml', coreProperties(created))
    if (pkg.has('docProps/app.xml')) {
      pkg.setXml(
        'docProps/app.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Lemonade Stand</Application></Properties>`
      )
    }
  }
  return pkg.toBuffer()
}
