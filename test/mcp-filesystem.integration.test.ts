import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpManager } from '../src/main/mcp/manager'
import type { McpServerConfig } from '@shared/types'
import { call, harness, say, tool } from './helpers/scripted-agent'

// End-to-end test of the MCP layer WITHOUT a model: it boots the real
// `@modelcontextprotocol/server-filesystem` as a stdio subprocess, connects the
// app's own McpManager to it, and drives real tool calls. This exercises the
// exact path a tool takes at runtime (connectAll -> listTools -> callTool),
// minus the non-deterministic LLM that would normally decide to call it.
describe('filesystem MCP server (integration)', () => {
  let root: string
  let manager: McpManager

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'lemonade-fs-test-'))
    manager = new McpManager()
    const server: McpServerConfig = {
      id: 'filesystem',
      transport: 'stdio',
      command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', root],
      // Wrong on purpose: the server's own labels have to win over such a list.
      readOnlyTools: ['write_file'],
      enabled: true
    }
    await manager.connectAll([server])
  })

  afterAll(async () => {
    await manager?.closeAll()
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('knows which tools change nothing from the labels the server sends', () => {
    expect(manager.isReadOnlyTool('filesystem__read_text_file')).toBe(true)
    expect(manager.isReadOnlyTool('filesystem__write_file')).toBe(false)
  })

  it('connects and reports the server as healthy', () => {
    const runtime = manager.getRuntime('filesystem')
    expect(runtime?.connected, `connect error: ${runtime?.error}`).toBe(true)
    expect(runtime?.toolCount ?? 0).toBeGreaterThan(0)
    expect(manager.filesystemRootForTool('filesystem__read_file')).toBe(root)
  })

  it('exposes tools namespaced as filesystem__<tool>', () => {
    const tools = manager.getTools()
    const names = tools.map((t) => t.qualifiedName)
    expect(names).toContain('filesystem__write_file')
    expect(names).toContain('filesystem__read_file')
    expect(names).toContain('filesystem__list_directory')
    // Every tool must belong to this server and carry a description.
    for (const tool of tools) {
      expect(tool.serverId).toBe('filesystem')
    }
  })

  it('writes a file through the tool and it lands on disk', async () => {
    const target = join(root, 'hello.txt')
    const body = 'Fresh lemonade, 50 cents'
    await manager.callTool('filesystem__write_file', { path: target, content: body })
    expect(readFileSync(target, 'utf8')).toBe(body)
  })

  it('previews and can undo an overwrite while keeping the filesystem server as the authority', async () => {
    const target = join(root, 'undo.txt')
    writeFileSync(target, 'before\n')
    const before = readFileSync(target, 'utf8')
    const args = { path: target, content: 'after\n' }
    const preview = await manager.previewFileMutation('filesystem__write_file', args)

    expect(preview?.diff).toContain('-before')
    expect(preview?.diff).toContain('+after')
    const result = await manager.callTool('filesystem__write_file', args, { previewId: preview?.id })
    expect(readFileSync(target, 'utf8')).toBe('after\n')
    expect(result.fileChange?.undoToken).toBeTruthy()

    await manager.undoFileChange(result.fileChange!.undoToken!)
    expect(readFileSync(target, 'utf8')).toBe(before)
  })

  it('marks new files as non-undoable when the server has no delete_file tool', async () => {
    const target = join(root, 'created-by-agent.txt')
    const args = { path: target, content: 'new file\n' }
    const preview = await manager.previewFileMutation('filesystem__write_file', args)
    expect(preview?.diff).toContain('+new file')
    expect(preview?.warning).toMatch(/cannot be undone/)

    const result = await manager.callTool('filesystem__write_file', args, { previewId: preview?.id })
    expect(readFileSync(target, 'utf8')).toBe('new file\n')

    expect(result.fileChange?.undoToken).toBeUndefined()
    expect(result.fileChange?.warning).toMatch(/does not provide delete_file/)
    expect(readFileSync(target, 'utf8')).toBe('new file\n')
  })

  it('refuses to apply a preview if the file changed while awaiting approval', async () => {
    const target = join(root, 'changed-during-approval.txt')
    writeFileSync(target, 'original')
    const args = { path: target, content: 'agent version' }
    const preview = await manager.previewFileMutation('filesystem__write_file', args)
    writeFileSync(target, 'user version')

    await expect(
      manager.callTool('filesystem__write_file', args, { previewId: preview?.id })
    ).rejects.toThrow(/changed after its preview/)
    expect(readFileSync(target, 'utf8')).toBe('user version')
  })

  it('uses the filesystem edit dry-run preview and refuses to undo over a later edit', async () => {
    const target = join(root, 'edit-undo.txt')
    writeFileSync(target, 'before\n')
    const args = { path: target, edits: [{ oldText: 'before', newText: 'after' }] }
    const preview = await manager.previewFileMutation('filesystem__edit_file', args)

    expect(preview?.diff).toContain('-before')
    expect(preview?.diff).toContain('+after')
    const result = await manager.callTool('filesystem__edit_file', args, { previewId: preview?.id })
    expect(readFileSync(target, 'utf8')).toBe('after\n')
    writeFileSync(target, 'user edit\n')

    await expect(manager.undoFileChange(result.fileChange!.undoToken!)).rejects.toThrow(/changed after the agent edit/)
    expect(readFileSync(target, 'utf8')).toBe('user edit\n')
  })

  it.each([
    { file: 'missing-for-preview.txt', before: null, reason: /does not exist or is not readable/ },
    { file: 'stale-edit.txt', before: 'current content\n', reason: /could not find exact match/i }
  ])('reports a failed preview of $file without dispatching the edit or ending the turn', async ({ file, before, reason }) => {
    const target = join(root, file)
    if (before !== null) writeFileSync(target, before)
    const name = 'filesystem__edit_file'
    const h = harness({
      tools: [tool(name)],
      steps: [
        call(name, { path: target, edits: [{ oldText: 'outdated content', newText: 'new content' }] }, 'edit'),
        say('No change was made.')
      ],
      approve: async ({ qualified, args }) => {
        const preview = await manager.previewFileMutation(qualified, args)
        return { allowed: true, filePreviewId: preview?.id }
      }
    })

    await h.run()

    expect(h.callTool).not.toHaveBeenCalled()
    expect(existsSync(target)).toBe(before !== null)
    if (before !== null) expect(readFileSync(target, 'utf8')).toBe(before)
    expect(h.of('tool_result')).toEqual([
      expect.objectContaining({ tool: 'edit_file', ok: false, preview: expect.stringMatching(reason) })
    ])
    expect(h.requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: 'tool', tool_call_id: 'edit', content: expect.stringMatching(reason)
    }))
    expect(h.done()).toMatchObject({ reason: 'final', stats: { toolFailures: 1 } })
  })

  it('reads the file back through the tool', async () => {
    const target = join(root, 'hello.txt')
    const result = await manager.callTool('filesystem__read_file', { path: target })
    expect(result.text).toContain('Fresh lemonade, 50 cents')
  })

  it('lists the directory and sees the file it wrote', async () => {
    const result = await manager.callTool('filesystem__list_directory', { path: root })
    expect(result.text).toContain('hello.txt')
  })

  it('surfaces tool errors instead of throwing (reading a missing file)', async () => {
    const result = await manager.callTool('filesystem__read_file', {
      path: join(root, 'does-not-exist.txt')
    })
    expect(result.text.toLowerCase()).toContain('error')
  })

  it('rejects an unknown qualified tool name', async () => {
    await expect(manager.callTool('filesystem__no_such_tool', {})).rejects.toThrow()
  })
})
