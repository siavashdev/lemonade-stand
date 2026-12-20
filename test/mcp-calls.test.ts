import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError
} from '@modelcontextprotocol/sdk/types.js'
import { DEFAULT_TOOL_TIMEOUT_MS, McpManager } from '../src/main/mcp/manager'

// A manager with one connected server whose client is a stand-in, so the way calls
// are made (the abort signal, the timeout) can be checked without a real server.
function managerWith(callTool: (...args: unknown[]) => unknown) {
  const manager = new McpManager()
  const internals = manager as unknown as Record<string, unknown>
  internals.connected = [{ id: 'srv', client: { callTool }, toolNames: new Map([['srv__read', 'read']]) }]
  internals.openaiTools = [
    {
      type: 'function',
      function: {
        name: 'srv__read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
      }
    }
  ]
  return manager
}

const textResult = { content: [{ type: 'text', text: 'file text' }] }

describe('McpManager tool lookup', () => {
  it('knows which tools exist and what arguments they take', () => {
    const manager = managerWith(async () => textResult)

    expect(manager.hasTool('srv__read')).toBe(true)
    expect(manager.hasTool('srv__nothing')).toBe(false)
    expect(manager.getToolSchema('srv__read')).toMatchObject({ required: ['path'] })
    expect(manager.getToolSchema('srv__nothing')).toBeUndefined()
  })
})

describe('McpManager.callTool', () => {
  it('passes the turn\'s abort signal and the default timeout to the server call', async () => {
    const callTool = vi.fn(async () => textResult)
    const manager = managerWith(callTool)
    const stop = new AbortController()

    const result = await manager.callTool('srv__read', { path: 'a' }, { signal: stop.signal })

    expect(result.text).toBe('file text')
    expect(callTool).toHaveBeenCalledWith({ name: 'read', arguments: { path: 'a' } }, undefined, {
      signal: stop.signal,
      timeout: DEFAULT_TOOL_TIMEOUT_MS,
      onprogress: expect.any(Function),
      resetTimeoutOnProgress: true
    })
  })

  it('takes the timeout from the setting or the call, and never lets the SDK fall back to its own at 0', async () => {
    const callTool = vi.fn(async () => textResult)
    const manager = managerWith(callTool)
    const timeoutOf = (call: number): unknown => (callTool.mock.calls[call] as unknown[])[2] as { timeout?: number }

    manager.toolTimeoutMs = 5_000
    await manager.callTool('srv__read', {})
    await manager.callTool('srv__read', {}, { timeoutMs: 9_000 })
    manager.toolTimeoutMs = 0
    await manager.callTool('srv__read', {})
    manager.toolTimeoutMs = 10 ** 12
    await manager.callTool('srv__read', {})

    expect(timeoutOf(0)).toMatchObject({ timeout: 5_000 })
    expect(timeoutOf(1)).toMatchObject({ timeout: 9_000 })
    // Left undefined the SDK would apply its own 60 seconds; the largest timer delay stands in for "none".
    expect(timeoutOf(2)).toMatchObject({ timeout: 2_147_483_647 })
    expect(timeoutOf(3)).toMatchObject({ timeout: 2_147_483_647 })
  })

  it('turns a timeout into a message that says the outcome is unknown', async () => {
    const manager = managerWith(async () => {
      throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
    })
    manager.toolTimeoutMs = 30_000

    await expect(manager.callTool('srv__read', {})).rejects.toThrow(
      /Timed out after 30 seconds waiting for read; the outcome is unknown, so check the current state before retrying/
    )
  })

  it('lets any other failure through unchanged, and refuses a tool no server owns', async () => {
    const manager = managerWith(async () => {
      throw new Error('server crashed')
    })

    await expect(manager.callTool('srv__read', {})).rejects.toThrow('server crashed')
    await expect(manager.callTool('srv__missing', {})).rejects.toThrow(/No connected server owns tool/)
  })
})

// A real MCP client and server joined in memory, with one tool that takes `ms` to
// answer and, when asked, reports progress every 50 ms while it works. The stand-in
// above only shows what is passed to the SDK; this shows what the SDK then does.
async function connectedManager(): Promise<{ manager: McpManager; close: () => Promise<void> }> {
  const server = new Server({ name: 'slow', version: '1' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'work', description: 'Work for a while', inputSchema: { type: 'object' as const } }]
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { ms = 0, progress = false } = (request.params.arguments ?? {}) as { ms?: number; progress?: boolean }
    const token = request.params._meta?.progressToken
    for (let waited = 0; waited < ms; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      if (progress && token !== undefined) {
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: waited }
        })
      }
    }
    return { content: [{ type: 'text' as const, text: 'finished' }] }
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  const manager = new McpManager()
  ;(manager as unknown as Record<string, unknown>).connected = [
    { id: 'srv', client, toolNames: new Map([['srv__work', 'work']]) }
  ]
  return {
    manager,
    close: async () => {
      await client.close()
      await server.close()
    }
  }
}

describe('McpManager.callTool against a real MCP server', () => {
  it('gives up on a call that stays silent past the timeout, with the outcome-unknown message', async () => {
    const { manager, close } = await connectedManager()
    manager.toolTimeoutMs = 150

    await expect(manager.callTool('srv__work', { ms: 600 })).rejects.toThrow(
      /Timed out after \d+ seconds waiting for work; the outcome is unknown/
    )
    await close()
  })

  it('keeps a call alive for as long as the server reports progress', async () => {
    const { manager, close } = await connectedManager()
    manager.toolTimeoutMs = 200

    const result = await manager.callTool('srv__work', { ms: 600, progress: true })

    expect(result.text).toBe('finished')
    await close()
  })

  it('does not report a Stop as a timeout', async () => {
    const { manager, close } = await connectedManager()
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 60)

    const failure = await manager.callTool('srv__work', { ms: 600 }, { signal: stop.signal }).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).not.toMatch(/Timed out|outcome is unknown/)
    await close()
  })
})
