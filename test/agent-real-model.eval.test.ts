import { describe, expect, it, vi } from 'vitest'
import { isIP } from 'node:net'
import { Agent } from '../src/main/agent/loop'
import { LemonadeClient } from '../src/main/lemonade/client'
import type { AgentEvent, ChatMessage } from '../src/shared/types'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'

const enabled = process.env.LEMONADE_EVAL === '1'
const baseUrl = process.env.LEMONADE_EVAL_BASE_URL ?? ''
const model = process.env.LEMONADE_EVAL_MODEL ?? ''

function assertLoopbackEndpoint(value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('LEMONADE_EVAL_BASE_URL must be a local Lemonade HTTP endpoint.')
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!['localhost', '::1'].includes(hostname) && !(isIP(hostname) === 4 && hostname.startsWith('127.'))) {
    throw new Error('Real-model evaluation is local-only; use localhost, 127.0.0.0/8, or ::1.')
  }
  if (!model) throw new Error('Set LEMONADE_EVAL_MODEL to a downloaded local chat model.')
}

describe.skipIf(!enabled)('real local model evaluation', () => {
  it(
    'discovers and loads a local tool, uses its result, and reports the verified answer',
    async () => {
      assertLoopbackEndpoint(baseUrl)
      const tool: ChatCompletionTool = {
        type: 'function',
        function: {
          name: 'local__multiply',
          description: 'Multiply two numbers and return the exact integer result.',
          parameters: {
            type: 'object',
            properties: {
              left: { type: 'integer' },
              right: { type: 'integer' }
            },
            required: ['left', 'right']
          }
        }
      }
      const mcp = {
        getOpenAiTools: () => [tool],
        getTools: () => [
          {
            qualifiedName: 'local__multiply',
            serverId: 'local',
            toolName: 'multiply',
            description: tool.function.description
          }
        ],
        getToolSchema: (name: string) => (name === 'local__multiply' ? tool.function.parameters : undefined),
        callTool: vi.fn(async (_name: string, args: Record<string, unknown>) => ({
          text: String(Number(args.left) * Number(args.right)),
          images: []
        }))
      }
      const client = new LemonadeClient(baseUrl, '', model)
      const agent = new Agent(
        client,
        mcp as never,
        8,
        'Use local MCP tools when asked. Discover and load any required tool before calling it. ' +
          'Use the tool result as the source of truth; do not guess its result.'
      )
      const history: ChatMessage[] = [{ role: 'user', content: 'Use the local multiply tool to calculate 6 times 7, then report the result.' }]
      const events: AgentEvent[] = []

      await agent.run(history, (event) => events.push(event), async () => true, undefined, async () => false)

      expect(mcp.callTool).toHaveBeenCalledWith('local__multiply', { left: 6, right: 7 }, expect.anything())
      expect(events.filter((event) => event.type === 'assistant_text').map((event) => event.text).join('\n')).toMatch(/\b42\b/)
      expect(events.find((event) => event.type === 'done')).toMatchObject({ reason: 'final' })
    },
    240_000
  )
})
