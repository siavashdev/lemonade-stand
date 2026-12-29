import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Engine } from '../src/main/documents/engine'
import { DocumentError } from '../src/main/documents/errors'
import { tempDir } from './helpers/office'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))

it('reports a synchronous spawn failure as a document error', async () => {
  const work = tempDir()
  try {
    vi.mocked(execFile).mockImplementationOnce(() => {
      throw Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' })
    })
    const engine = new Engine(process.execPath, work.path)
    const creation = engine.create(join(work.path, 'report.docx'))
    await expect(creation).rejects.toBeInstanceOf(DocumentError)
    await expect(creation).rejects.toThrow('The document engine could not run: spawn UNKNOWN')
    if (process.platform === 'win32') {
      await expect(creation).rejects.toThrow('Windows Application Control')
    }
  } finally {
    work.remove()
  }
})
