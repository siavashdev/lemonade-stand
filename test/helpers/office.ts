// Fixtures for the Documents tool tests: small Word files written as XML so their
// structure (split runs, fields, existing revisions) is exactly what a test needs.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from '../../src/main/documents/engine'
import { element, NS, OoxmlPackage } from '../../src/main/documents/ooxml'
import { blankDocument } from '../../src/main/documents/word/house'
import { resolvedText } from '../../src/main/documents/word/check'
import { ownRevision } from '../../src/main/documents/word/edit'

export const ENGINE_BINARY = join(
  __dirname,
  '..',
  '..',
  'resources',
  'bin',
  'officecli',
  process.platform === 'win32' ? 'officecli.exe' : 'officecli'
)

/** Engine tests run wherever the binary was fetched, and must run in CI. */
export const engineMissing = !existsSync(ENGINE_BINARY) && !process.env.CI

export function tempDir(prefix = 'lemonade-documents-'): { path: string; remove: () => void } {
  // Resolved as the tools resolve paths (macOS links /var, Windows shortens names).
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) }
}

export function testEngine(workDir: string): Engine {
  return new Engine(ENGINE_BINARY, workDir)
}

const escape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function r(text: string, rPr = ''): string {
  return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${escape(text)}</w:t></w:r>`
}

export function p(content: string, pPr = ''): string {
  return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${content}</w:p>`
}

export function table(rows: string[][], widths = [4500, 4500]): string {
  return (
    '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>' +
    `<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>` +
    rows
      .map((row) => `<w:tr>${row.map((cell, i) => `<w:tc><w:tcPr><w:tcW w:w="${widths[i]}" w:type="dxa"/></w:tcPr>${p(r(cell))}</w:tc>`).join('')}</w:tr>`)
      .join('') +
    '</w:tbl>'
  )
}

/** A .docx whose body is `body`, with the house styles and lists available. */
export async function docx(body: string): Promise<Buffer> {
  const pkg = await OoxmlPackage.load(await blankDocument('Test'), 'test.docx')
  pkg.setXml(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${NS.w}" xmlns:r="${NS.r}"><w:body>${body}` +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>'
  )
  return pkg.toBuffer()
}

export function write(dir: string, name: string, data: Buffer): string {
  const path = join(dir, name)
  writeFileSync(path, data)
  return path
}

export async function textOf(data: Buffer, mode: 'accept' | 'reject', revisions?: ReadonlySet<string>): Promise<string[]> {
  const pkg = await OoxmlPackage.load(data, 'x.docx')
  const doc = (await pkg.xml('word/document.xml'))!
  const ours = revisions && ownRevision(revisions)
  return resolvedText(element(doc.documentElement!, 'body')!, mode, ours)
}

export async function xmlOf(data: Buffer, part = 'word/document.xml'): Promise<string> {
  const pkg = await OoxmlPackage.load(data, 'x.docx')
  return (await pkg.bytes(part))!.toString('utf8')
}
