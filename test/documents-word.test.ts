import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { OoxmlPackage } from '../src/main/documents/ooxml'
import { editWord, wordHunks, type WordOperation } from '../src/main/documents/word/edit'
import { readWord } from '../src/main/documents/word/model'
import { wordRead } from '../src/main/documents/word/render'
import { docx, engineMissing, p, r, table, tempDir, testEngine, textOf, write, xmlOf } from './helpers/office'

const BOLD = '<w:b/>'

describe('wordHunks', () => {
  it('changes only the words that differ', () => {
    expect(wordHunks('within 30 days', 'within 45 days')).toEqual([{ from: 7, to: 9, text: '45' }])
    expect(wordHunks('Effective Threat Modeling', 'Effective Threat Modeling (revised)')).toEqual([
      { from: 25, to: 25, text: ' (revised)' }
    ])
  })
})

describe.skipIf(engineMissing)('editing Word documents', () => {
  let dir: ReturnType<typeof tempDir>
  beforeAll(() => {
    dir = tempDir()
  })
  afterAll(() => dir.remove())

  /** Apply operations and check the result is valid and undoes back to the original. */
  async function edit(source: Buffer, operations: WordOperation[], tracked = true) {
    const pkg = await OoxmlPackage.load(source, 'in.docx')
    const result = await editWord(pkg, operations, { tracked })
    const output = await pkg.toBuffer()
    const engine = testEngine(dir.path)
    expect(await engine.validate(write(dir.path, 'out.docx', output))).toEqual([])
    if (tracked) {
      // Rejecting only this edit's changes restores the original exactly.
      expect(await textOf(output, 'reject', result.revisions)).toEqual(await textOf(source, 'accept'))
      expect(await textOf(output, 'reject')).toEqual(await textOf(source, 'reject'))
    }
    return { output, result, accepted: await textOf(output, 'accept') }
  }

  it('tracks a replacement across formatting runs and keeps each run\'s style', async () => {
    const source = await docx(p(r('Contact the ') + r('Administrator', BOLD) + r(' user within 30 ') + r('days.', BOLD)))
    const { output, accepted, result } = await edit(source, [
      { op: 'replace', find: 'the Administrator user within 30 days', with: 'the Administrator account within 45 days' }
    ])
    expect(accepted).toEqual(['Contact the Administrator account within 45 days.'])
    const xml = await xmlOf(output)
    // "Administrator" is neither deleted nor reinserted, so it stays bold.
    expect(xml).not.toMatch(/<w:delText[^>]*>Administrator/)
    expect(xml).toMatch(/<w:b\/><\/w:rPr><w:t[^>]*>Administrator</)
    expect(xml).toContain('w:author="Lemonade"')
    expect(result.diff).toEqual([
      '- P1: Contact the Administrator user within 30 days.',
      '+ P1: Contact the Administrator account within 45 days.'
    ])
  })

  it('replaces only when the target is unambiguous', async () => {
    const source = await docx(p(r('Lemon')) + p(r('Lemon tart')))
    const pkg = await OoxmlPackage.load(source, 'in.docx')
    await expect(editWord(pkg, [{ op: 'replace', find: 'Lemon', with: 'Lime' }], { tracked: true })).rejects.toThrow(
      /appears 2 times \(P1, P2\)/
    )
    const { accepted } = await edit(source, [{ op: 'replace', find: 'Lemon', with: 'Lime', all: true }])
    expect(accepted).toEqual(['Lime', 'Lime tart'])
  })

  it('keeps curly quotes and edits text inside someone else\'s tracked insertion', async () => {
    const theirs = `<w:ins w:id="7" w:author="Ana" w:date="2026-01-01T00:00:00Z">${r('“fresh” juice')}</w:ins>`
    const source = await docx(p(r('We sell ') + theirs + r(' daily.')))
    const { output, accepted } = await edit(source, [{ op: 'replace', find: '"fresh" juice', with: '"cold" juice' }], true)
    expect(accepted).toEqual(['We sell “cold” juice daily.'])
    expect(await xmlOf(output)).toContain('w:author="Ana"')
  })

  it('can replace text it inserted earlier in the same call', async () => {
    const source = await docx(p(r('Price: 3 dollars each.')))
    const { accepted } = await edit(source, [
      { op: 'replace', find: '3', with: '4' },
      { op: 'replace', find: '4', with: '5' }
    ])
    expect(accepted).toEqual(['Price: 5 dollars each.'])
  })

  it('never removes pictures or footnote marks when removing text', async () => {
    const drawing = '<w:r><w:t xml:space="preserve">Logo </w:t><w:footnoteReference w:id="1"/><w:t xml:space="preserve"> here</w:t></w:r>'
    const source = await docx(p(drawing))
    const pkg = await OoxmlPackage.load(source, 'in.docx')
    await editWord(pkg, [{ op: 'replace', find: 'Logo  here', with: 'Mark' }], { tracked: false })
    expect(await xmlOf(await pkg.toBuffer())).toContain('<w:footnoteReference w:id="1"/>')
  })

  it('refuses to edit text a field generates', async () => {
    const field =
      '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> REF x </w:instrText></w:r>' +
      '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' + r('Section 3') + '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
    const pkg = await OoxmlPackage.load(await docx(p(r('See ') + field)), 'in.docx')
    await expect(editWord(pkg, [{ op: 'replace', find: 'Section 3', with: 'Section 4' }], { tracked: true })).rejects.toThrow(/field/)
  })

  it('inserts Markdown as tracked paragraphs that continue the list they join', async () => {
    const item = (text: string): string => p(r(text), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>')
    const source = await docx(p(r('Steps to make it:')) + item('Squeeze') + item('Sweeten') + p(r('Enjoy.')))
    const { output, accepted } = await edit(source, [
      { op: 'insert', after: 3, text: '1. Chill **well**' },
      { op: 'insert', after: 4, text: '## Serving\n\n| Size | Price |\n| --- | --- |\n| Large | $3 |' }
    ])
    expect(accepted).toEqual(['Steps to make it:', 'Squeeze', 'Sweeten', 'Chill well', 'Enjoy.', 'Serving', 'Size', 'Price', 'Large', '$3', ''])
    const model = await readWord(await OoxmlPackage.load(output, 'out.docx'))
    expect(model.paragraphs[3].list).toEqual({ kind: 'number', level: 0, numId: '2' })
    expect(wordRead(model)).toContain('P4 [numbered]: {+Chill well+}')
  })

  it('tracks deletions, style changes and comments', async () => {
    const source = await docx(p(r('Terms')) + p(r('Optional clause about sugar.')) + p(r('Payment is due in 30 days.')))
    const { output, accepted } = await edit(source, [
      { op: 'set_style', paragraph: 1, style: 'Heading 1' },
      { op: 'delete', paragraph: 2 },
      { op: 'comment', paragraph: 3, find: '30 days', text: 'Confirm with finance.' }
    ])
    expect(accepted).toEqual(['Terms', 'Payment is due in 30 days.'])
    const xml = await xmlOf(output)
    expect(xml).toContain('<w:pStyle w:val="Heading1"/>')
    expect(xml).toContain('<w:pPrChange')
    expect(xml).toMatch(/commentRangeStart w:id="0"\/><w:r><w:t[^>]*>30 days<\/w:t><\/w:r><w:commentRangeEnd/)
    expect(await xmlOf(output, 'word/comments.xml')).toContain('Confirm with finance.')
  })

  it('tracks table rows and cells', async () => {
    const source = await docx(table([['Item', 'Price'], ['Lemons', '120'], ['Sugar', '45']]) + p(r('End')))
    const { accepted } = await edit(source, [
      { op: 'set_cell', table: 1, row: 2, column: 2, text: '130' },
      { op: 'add_row', table: 1, cells: ['Cups', '40'] },
      { op: 'delete_row', table: 1, row: 3 }
    ])
    expect(accepted).toEqual(['Item', 'Price', 'Lemons', '130', 'Cups', '40', 'End'])
  })

  it('changes text added by an earlier call, and another author\'s paragraph, as tracked changes', async () => {
    const theirs = `<w:ins w:id="7" w:author="Ana" w:date="2026-01-01T00:00:00Z">${r('Ana added this.')}</w:ins>`
    const theirMark = '<w:rPr><w:ins w:id="8" w:author="Ana" w:date="2026-01-01T00:00:00Z"/></w:rPr>'
    const first = await edit(await docx(p(r('Pay within 30 days.')) + p(theirs, theirMark) + p(r('End'))), [
      { op: 'replace', find: '30', with: '45' }
    ])
    const { accepted } = await edit(first.output, [
      { op: 'replace', find: '45 days', with: '60 days' },
      { op: 'delete', paragraph: 2 }
    ])
    expect(accepted).toEqual(['Pay within 60 days.', 'End'])
  })

  it('removes only the text asked for, and keeps rows and inserts in the order given', async () => {
    const source = await docx(p(r('Sugar is optional. Lemons are not.')) + table([['Item', 'Price'], ['Lemons', '1']]))
    const { accepted } = await edit(source, [
      { op: 'delete', find: 'Sugar is optional.' },
      { op: 'insert', after: 1, text: 'First.' },
      { op: 'insert', after: 1, text: 'Second.' },
      { op: 'add_row', table: 1, cells: ['Sugar', '2'] },
      { op: 'add_row', table: 1, cells: ['Ice', '3'] }
    ])
    expect(accepted).toEqual([' Lemons are not.', 'First.', 'Second.', 'Item', 'Price', 'Lemons', '1', 'Sugar', '2', 'Ice', '3'])
  })

  it('can insert where it just removed when updating in place, and never splits a field', async () => {
    const toc =
      p('<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' + r('Intro 1')) +
      p('<w:r><w:fldChar w:fldCharType="end"/></w:r>') + p(r('Old.'))
    const source = await docx(toc)
    const { accepted } = await edit(source, [{ op: 'delete', paragraph: 3 }, { op: 'insert', after: 3, text: 'New.' }], false)
    expect(accepted).toEqual(['Intro 1', '', 'New.'])
    for (const tracked of [true, false]) {
      const pkg = await OoxmlPackage.load(source, 'in.docx')
      await expect(editWord(pkg, [{ op: 'delete', paragraph: 1 }], { tracked })).rejects.toThrow(/field/)
    }
  })

  it('starts numbered lists with their own definition, also inside quotes', async () => {
    const pkg = await OoxmlPackage.load(await docx(p(r('Terms'), '<w:pStyle w:val="Heading1"/>')), 'in.docx')
    // Word ends some numbering parts with a cleanup marker, which everything new goes before.
    const numbering = (await pkg.xml('word/numbering.xml'))!.documentElement!
    numbering.appendChild(numbering.ownerDocument!.createElementNS(numbering.namespaceURI, 'w:numIdMacAtCleanup')).setAttributeNS(numbering.namespaceURI, 'w:val', '1')
    pkg.changed('word/numbering.xml')
    const source = await pkg.toBuffer()
    const definitions = async (data: Buffer) => (await xmlOf(data, 'word/numbering.xml')).match(/<w:abstractNum /g)!.length
    const { output } = await edit(source, [{ op: 'insert', after: 1, text: '> 1. One\n> 2. Two' }])
    expect(await definitions(output)).toBe((await definitions(source)) + 1)
    const again = await edit(output, [{ op: 'insert', after: 1, text: '1. Three' }])
    expect(await definitions(again.output)).toBe((await definitions(source)) + 2)
  })

  it('changes the copy directly, with no revisions, when asked to update in place', async () => {
    const source = await docx(p(r('Price: 3 dollars.')) + p(r('Old.')))
    const { output, accepted } = await edit(source, [
      { op: 'replace', find: '3', with: '4' },
      { op: 'delete', find: 'Old.' }
    ], false)
    expect(accepted).toEqual(['Price: 4 dollars.'])
    expect(await xmlOf(output)).not.toMatch(/<w:(ins|del)\b/)
  })
})
