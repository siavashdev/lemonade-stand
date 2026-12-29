import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { DOCUMENTS_COMMAND } from '../src/main/documents/protocol'
import { McpManager, resolveStdioLaunch } from '../src/main/mcp/manager'
import { engineMissing, tempDir } from './helpers/office'

const ROOT = join(__dirname, '..')

// Runs the Documents server as the app does: bundled, started through McpManager,
// previewed for approval, committed and undone.
describe.skipIf(engineMissing)('documents MCP server (integration)', () => {
  // Under node_modules so the bundle's imports resolve from the project.
  const out = join(ROOT, 'node_modules', '.cache', `documents-test-${process.pid}`)
  const script = join(out, 'documents.mjs')
  let dir: ReturnType<typeof tempDir>
  let manager: McpManager
  const server = () => ({
    id: 'documents',
    transport: 'stdio' as const,
    command: DOCUMENTS_COMMAND,
    args: [dir.path],
    env: { LEMONADE_DOCUMENTS_SCRIPT: script },
    enabled: true
  })
  const context = { sessionId: 'chat-1', chatName: 'Menu planning', attachments: [] }

  beforeAll(async () => {
    mkdirSync(out, { recursive: true })
    await build({
      entryPoints: [join(ROOT, 'src', 'main', 'documents', 'main.ts')],
      outfile: script,
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'esm'
    })
    dir = tempDir()
    manager = new McpManager()
    await manager.connectAll([server()])
  })

  afterAll(async () => {
    await manager?.closeAll()
    dir?.remove()
    rmSync(out, { recursive: true, force: true })
  })

  it('offers the model its tools but not the undo only the app calls', () => {
    const runtime = manager.getRuntime('documents')
    expect(runtime?.connected, `connect error: ${runtime?.error}`).toBe(true)
    const names = manager.getTools().map((t) => t.qualifiedName)
    expect(names).toContain('documents__doc_edit')
    expect(names).not.toContain('documents__doc_undo')
    expect(manager.isReadOnlyTool('documents__doc_read')).toBe(true)
    expect(manager.isReadOnlyTool('documents__doc_edit')).toBe(false)
  })

  it('saves exactly the previewed change and undoes it', async () => {
    const args = { path: 'Menu.docx', markdown: '# Menu\n\n- Lemonade\n' }
    const preview = await manager.previewFileMutation('documents__doc_create', args, context)
    const file = join(dir.path, 'Menu planning', 'output', 'Menu.docx')
    expect(preview?.diff).toContain('+ # Menu')
    expect(preview?.path).toBe(file)
    expect(existsSync(file)).toBe(false)

    const result = await manager.callTool('documents__doc_create', args, { previewId: preview!.id, context })
    expect(result.text).toContain(`Saved ${join('Menu planning', 'output', 'Menu.docx')}`)
    expect(readFileSync(file).subarray(0, 2).toString('latin1')).toBe('PK')

    await manager.undoFileChange(result.fileChange!.undoToken!)
    expect(existsSync(file)).toBe(false)
  })

  it('reports a change that could not be prepared to the model, not the user', async () => {
    const args = { path: 'missing.docx', operations: [{ op: 'delete', paragraph: 1 }] }
    const preview = await manager.previewFileMutation('documents__doc_edit', args, context)
    expect(preview?.error).toContain('no file missing.docx')
    const result = await manager.callTool('documents__doc_edit', args, { previewId: preview!.id, context })
    expect(result.text).toBe(preview!.error)
    expect(result.text.startsWith('Tool error:')).toBe(true)
  })

  it('keeps the filesystem tools away from Office files', async () => {
    const files = new McpManager()
    await files.connectAll([server(), { id: 'filesystem', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', dir.path], enabled: true }])
    try {
      const args = { path: join(dir.path, 'report.docx'), content: 'plain text' }
      const preview = await files.previewFileMutation('filesystem__write_file', args)
      expect(preview?.error).toContain('doc_create')
      const result = await files.callTool('filesystem__write_file', args, { previewId: preview!.id })
      expect(result.text).toContain('Office file')
      expect(existsSync(args.path)).toBe(false)
    } finally {
      await files.closeAll()
    }
  })

  it('starts on Electron-as-Node, as in the app', async () => {
    const electron = createRequire(import.meta.url)('electron') as string
    const launch = resolveStdioLaunch(server())
    const client = new Client({ name: 'lemonade-stand-test', version: '0.0.0' })
    await client.connect(new StdioClientTransport({ command: electron, args: launch.args, env: launch.env }))
    try {
      const result = await client.callTool({ name: 'doc_create', arguments: { path: 'e.docx', markdown: '# Electron\n' } })
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
      expect(existsSync(join(dir.path, 'Chat', 'output', 'e.docx'))).toBe(true)
    } finally {
      await client.close()
    }
  })
})
