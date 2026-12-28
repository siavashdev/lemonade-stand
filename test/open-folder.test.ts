import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openFolderOnLinux } from '../src/main/open-folder'

describe.skipIf(process.platform === 'win32')('Linux folder opener', () => {
  let root: string
  const originalPath = process.env.PATH
  const originalOutput = process.env.FOLDER_TEST_OUTPUT

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'lemonade-open-folder-'))
    process.env.PATH = `${root}${delimiter}${originalPath ?? ''}`
    process.env.FOLDER_TEST_OUTPUT = join(root, 'output')
  })

  afterAll(() => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    if (originalOutput === undefined) delete process.env.FOLDER_TEST_OUTPUT
    else process.env.FOLDER_TEST_OUTPUT = originalOutput
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('passes a folder with spaces and URL characters as one file URL', async () => {
    writeFileSync(join(root, 'xdg-open'), '#!/bin/sh\nprintf "%s" "$1" > "$FOLDER_TEST_OUTPUT"\n', { mode: 0o755 })
    const folder = join(root, 'folder #1')

    await openFolderOnLinux(folder)

    expect(readFileSync(join(root, 'output'), 'utf8')).toBe(pathToFileURL(folder).href)
  })

  it('reports launcher failures', async () => {
    writeFileSync(join(root, 'xdg-open'), '#!/bin/sh\necho "no file manager" >&2\nexit 1\n', { mode: 0o755 })

    await expect(openFolderOnLinux(root)).rejects.toThrow('no file manager')
  })
})
