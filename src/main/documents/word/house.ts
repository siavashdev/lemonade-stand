// The house style: what a new Word document looks like, and the definitions added to
// an existing one when generated content needs a style or list it does not have.
import JSZip from 'jszip'
import { NS } from '../ooxml'

const W = `xmlns:w="${NS.w}" xmlns:r="${NS.r}"`
const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

function heading(level: number, size: number, color: string, before: number): string {
  return (
    `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/>` +
    `<w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/>` +
    `<w:spacing w:before="${before}" w:after="80"/><w:outlineLvl w:val="${level - 1}"/></w:pPr>` +
    `<w:rPr><w:b/>${level > 3 ? '<w:i/>' : ''}<w:color w:val="${color}"/><w:sz w:val="${size}"/></w:rPr></w:style>`
  )
}

/** Paragraph, character and table styles, keyed by style id. */
export const HOUSE_STYLES: Record<string, { name: string; xml: string }> = {
  Title: {
    name: 'Title',
    xml:
      '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
      '<w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3864"/><w:sz w:val="40"/></w:rPr></w:style>'
  },
  Heading1: { name: 'heading 1', xml: heading(1, 32, '2E5597', 360) },
  Heading2: { name: 'heading 2', xml: heading(2, 26, '2E5597', 240) },
  Heading3: { name: 'heading 3', xml: heading(3, 24, '1F3864', 200) },
  Heading4: { name: 'heading 4', xml: heading(4, 22, '1F3864', 160) },
  Heading5: { name: 'heading 5', xml: heading(5, 22, '1F3864', 160) },
  Heading6: { name: 'heading 6', xml: heading(6, 22, '595959', 160) },
  ListParagraph: {
    name: 'List Paragraph',
    xml:
      '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/>' +
      '<w:pPr><w:spacing w:after="60"/><w:ind w:left="720"/></w:pPr></w:style>'
  },
  Quote: {
    name: 'Quote',
    xml:
      '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
      '<w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="BFBFBF"/></w:pBdr><w:ind w:left="567" w:right="567"/></w:pPr>' +
      '<w:rPr><w:i/><w:color w:val="595959"/></w:rPr></w:style>'
  },
  CodeBlock: {
    name: 'Code Block',
    xml:
      '<w:style w:type="paragraph" w:customStyle="1" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:qFormat/>' +
      '<w:pPr><w:keepLines/><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>' +
      '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/></w:rPr></w:style>'
  },
  Hyperlink: {
    name: 'Hyperlink',
    xml:
      '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:unhideWhenUsed/>' +
      '<w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>'
  },
  TableGrid: {
    name: 'Table Grid',
    xml:
      '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/>' +
      '<w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:tblPr><w:tblBorders>' +
      ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
        .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`)
        .join('') +
      '</w:tblBorders><w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>'
  }
}

function level(ilvl: number, format: string, text: string): string {
  return (
    `<w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/>` +
    `<w:pPr><w:ind w:left="${720 * (ilvl + 1)}" w:hanging="360"/></w:pPr></w:lvl>`
  )
}

export function abstractNumXml(id: number, kind: 'bullet' | 'number'): string {
  const levels = Array.from({ length: 9 }, (_, i) =>
    kind === 'bullet'
      ? level(i, 'bullet', ['•', '◦', '▪'][i % 3])
      : level(i, ['decimal', 'lowerLetter', 'lowerRoman'][i % 3], `%${i + 1}.`)
  )
  return `<w:abstractNum ${W} w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${levels.join('')}</w:abstractNum>`
}

export const PAGE = {
  letter: { w: 12240, h: 15840, text: 9360 },
  a4: { w: 11906, h: 16838, text: 9026 }
} as const

export type PageSize = keyof typeof PAGE

export function localPageSize(): PageSize {
  return /-(US|CA|MX|PH)$/i.test(Intl.DateTimeFormat().resolvedOptions().locale) ? 'letter' : 'a4'
}

const escapeXml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function coreProperties(title: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z')
  return (
    `${DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${escapeXml(title)}</dc:title><dc:creator>Lemonade Stand</dc:creator>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified>` +
    '</cp:coreProperties>'
  )
}

/** An empty document in the house style, with page numbers in the footer. */
export async function blankDocument(title: string, size: PageSize = localPageSize()): Promise<Buffer> {
  const page = PAGE[size]
  const zip = new JSZip()
  const main = 'application/vnd.openxmlformats-officedocument.wordprocessingml'
  zip.file(
    '[Content_Types].xml',
    `${DECL}<Types xmlns="${NS.ct}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Override PartName="/word/document.xml" ContentType="${main}.document.main+xml"/>` +
      `<Override PartName="/word/styles.xml" ContentType="${main}.styles+xml"/>` +
      `<Override PartName="/word/numbering.xml" ContentType="${main}.numbering+xml"/>` +
      `<Override PartName="/word/settings.xml" ContentType="${main}.settings+xml"/>` +
      `<Override PartName="/word/footer1.xml" ContentType="${main}.footer+xml"/>` +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    `${DECL}<Relationships xmlns="${NS.rel}"><Relationship Id="rId1" Type="${NS.r}/officeDocument" Target="word/document.xml"/>` +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      `<Relationship Id="rId3" Type="${NS.r}/extended-properties" Target="docProps/app.xml"/></Relationships>`
  )
  zip.file('docProps/core.xml', coreProperties(title))
  zip.file(
    'docProps/app.xml',
    `${DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Lemonade Stand</Application></Properties>`
  )
  zip.file(
    'word/_rels/document.xml.rels',
    `${DECL}<Relationships xmlns="${NS.rel}"><Relationship Id="rId1" Type="${NS.r}/styles" Target="styles.xml"/>` +
      `<Relationship Id="rId2" Type="${NS.r}/numbering" Target="numbering.xml"/>` +
      `<Relationship Id="rId3" Type="${NS.r}/settings" Target="settings.xml"/>` +
      `<Relationship Id="rId4" Type="${NS.r}/footer" Target="footer1.xml"/></Relationships>`
  )
  zip.file(
    'word/document.xml',
    `${DECL}<w:document ${W}><w:body><w:sectPr><w:footerReference w:type="default" r:id="rId4"/>` +
      `<w:pgSz w:w="${page.w}" w:h="${page.h}"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>` +
      '</w:sectPr></w:body></w:document>'
  )
  zip.file(
    'word/styles.xml',
    `${DECL}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/>` +
      '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
      Object.values(HOUSE_STYLES).map((s) => s.xml).join('') +
      '</w:styles>'
  )
  zip.file(
    'word/numbering.xml',
    `${DECL}<w:numbering ${W}>${abstractNumXml(0, 'bullet')}${abstractNumXml(1, 'number')}` +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>'
  )
  zip.file(
    'word/settings.xml',
    `${DECL}<w:settings ${W}><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/>` +
      '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>'
  )
  zip.file(
    'word/footer1.xml',
    `${DECL}<w:ftr ${W}><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>`
  )
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
