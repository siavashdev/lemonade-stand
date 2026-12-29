import { describe, expect, it, vi } from 'vitest'
import { READ, call, harness, say } from './helpers/scripted-agent'

describe('on-demand MCP tools', () => {
  it('starts with discovery helpers and keeps loaded schemas for the rest of the turn', async () => {
    const h = harness({
      tools: [READ],
      preloadTools: false,
      steps: [
        call('discover_tools', { query: 'read' }),
        call('load_tools', { names: ['srv__read'] }),
        call('srv__read', { path: '/tmp/example.txt' }),
        say('Read complete.')
      ]
    })

    await h.run()

    const names = (index: number): string[] => h.requests[index].tools.map((tool) => tool.function.name)
    expect(names(0)).toContain('discover_tools')
    expect(names(0)).not.toContain('srv__read')
    expect(names(2)).toContain('srv__read')
    expect(names(3)).toContain('srv__read')
    expect(h.callTool).toHaveBeenCalledWith('srv__read', { path: '/tmp/example.txt' }, expect.anything())
    expect(h.history.some((message) => message.role === 'tool' && /Loaded srv__read/.test(String(message.content)))).toBe(true)
  })

  it('loads and runs a tool called without loading it, still asking for approval', async () => {
    const approve = vi.fn(async () => true)
    const h = harness({
      tools: [READ],
      preloadTools: false,
      approve,
      // The name also lacks its server prefix.
      steps: [call('read', { path: '/tmp/example.txt' }), say('Read complete.')]
    })

    await h.run()

    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ qualified: 'srv__read' }))
    expect(h.callTool).toHaveBeenCalledWith('srv__read', { path: '/tmp/example.txt' }, expect.anything())
    expect(h.requests[1].tools.map((tool) => tool.function.name)).toContain('srv__read')
  })
})
