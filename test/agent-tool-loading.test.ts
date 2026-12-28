import { describe, expect, it } from 'vitest'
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

  it('does not execute a discovered MCP tool until it has been loaded', async () => {
    const h = harness({
      tools: [READ],
      preloadTools: false,
      steps: [call('srv__read', { path: '/tmp/example.txt' }), say('I need the tool first.')]
    })

    await h.run()

    expect(h.callTool).not.toHaveBeenCalled()
    expect(h.history.some((message) => message.role === 'tool' && /has not been loaded/.test(String(message.content)))).toBe(true)
  })
})
