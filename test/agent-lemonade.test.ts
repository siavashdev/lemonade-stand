import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Agent } from '../src/main/agent/loop'
import { LemonadeClient } from '../src/main/lemonade/client'
import type { AgentEvent, ChatMessage } from '../src/shared/types'
import { tool, WRITE } from './helpers/scripted-agent'

// The real Agent driving the real LemonadeClient over HTTP, against a stand-in
// server that streams scripted replies. The loop's own tests fake the client, and
// the client's tests fake the loop; this checks the seam between them: what the
// stream parser makes of a reply that was cut off, went silent or said nothing,
// and what the request carries on the next attempt.

type Reply =
  | { text: string; finish?: string }
  | { call: { name: string; args: string }; finish?: string }
  | { calls: { name: string; args: string }[]; finish?: string }
  | { loop: true }
  | { empty: true }
  | { hang: true }

interface Stand {
  url: string
  /** The bodies of the chat requests received, in order. */
  requests: Record<string, unknown>[]
  script: Reply[]
  close: () => Promise<void>
}

async function startStand(): Promise<Stand> {
  const stand: Stand = { url: '', requests: [], script: [], close: async () => {} }
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/^\/api\/v1/, '')
      const json = (value: unknown): void => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (req.method === 'GET' && path === '/health') return json({ status: 'ok', all_models_loaded: [] })
      if (req.method === 'GET' && path.startsWith('/models/')) {
        return json({ id: 'Qwen3-4B', recipe: 'llamacpp', downloaded: true })
      }
      if (req.method === 'POST' && path === '/chat/completions') {
        stand.requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
        return void stream(res, stand.script.shift())
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  stand.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`
  stand.close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  return stand
}

function stream(res: ServerResponse, reply: Reply | undefined): void {
  const chunk = (delta: unknown, finish: string | null = null): string =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test',
      choices: [{ index: 0, delta, finish_reason: finish }]
    })}\n\n`
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(chunk({ role: 'assistant' }))
  if (!reply) return void res.end(`${chunk({ content: 'no more script' }, 'stop')}data: [DONE]\n\n`)
  if ('hang' in reply) return
  if ('loop' in reply) {
    for (let i = 0; i < 700 && !res.destroyed; i++) {
      res.write(chunk({ content: 'The same sentence once more. ' }))
    }
    return void res.end()
  }
  if ('call' in reply || 'calls' in reply) {
    const list = 'calls' in reply ? reply.calls : [reply.call]
    list.forEach(({ name, args }, index) => {
      res.write(chunk({ tool_calls: [{ index, id: `call_${index + 1}`, type: 'function', function: { name, arguments: '' } }] }))
      // The arguments arrive in pieces, as a real server sends them.
      for (let i = 0; i < args.length; i += 12) {
        res.write(chunk({ tool_calls: [{ index, function: { arguments: args.slice(i, i + 12) } }] }))
      }
    })
    return void res.end(`${chunk({}, reply.finish ?? 'tool_calls')}data: [DONE]\n\n`)
  }
  if ('text' in reply) res.write(chunk({ content: reply.text }))
  res.end(`${chunk({}, ('finish' in reply && reply.finish) || 'stop')}data: [DONE]\n\n`)
}

let stand: Stand

beforeEach(async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  stand = await startStand()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await stand.close()
})

// The model gets one tool, `srv__write`, whose calls are recorded.
function setup(
  replyCap = 2048,
  tools = [WRITE],
  callTool?: (
    name: string,
    args: Record<string, unknown>
  ) => Promise<{ text: string; images: never[]; fileChange?: { path: string; diff: string } }>
): {
  client: LemonadeClient
  agent: Agent
  written: Record<string, unknown>[]
  run: (history?: ChatMessage[]) => Promise<AgentEvent[]>
} {
  const client = new LemonadeClient(stand.url, '', 'Qwen3-4B', 16384, 512, replyCap)
  const written: Record<string, unknown>[] = []
  const mcp = {
    getOpenAiTools: () => tools,
    getToolSchema: (name: string) => tools.find((tool) => tool.function.name === name)?.function.parameters,
    callTool: callTool ?? (async (_name: string, args: Record<string, unknown>) => {
      written.push(args)
      return { text: 'written', images: [] }
    })
  }
  const agent = new Agent(client, mcp as never, 20, '', 0)
  agent.retryBackoffMs = [0, 0]
  const run = async (history: ChatMessage[] = [{ role: 'user', content: 'write the file' }]) => {
    const events: AgentEvent[] = []
    await agent.run(history, (e) => events.push(e), async () => true)
    return events
  }
  return { client, agent, written, run }
}

const doneOf = (events: AgentEvent[]): Extract<AgentEvent, { type: 'done' }> =>
  events.find((e): e is Extract<AgentEvent, { type: 'done' }> => e.type === 'done')!

describe('the agent against a server that streams its replies', () => {
  it('builds the final receipt from file changes, browser navigations and failed calls', async () => {
    const navigate = tool('srv__browser_navigate', { url: { type: 'string' } }, ['url'])
    stand.script = [
      { call: { name: 'update_plan', args: JSON.stringify({ steps: [{ title: 'Update and browse', status: 'in-progress' }] }) } },
      { call: { name: 'load_tools', args: JSON.stringify({ names: ['srv__write', navigate.function.name] }) } },
      { call: { name: 'srv__write', args: JSON.stringify({ path: '/work/report.md', content: 'done' }) } },
      { call: { name: navigate.function.name, args: JSON.stringify({ url: 'https://example.com/report?token=hidden' }) } },
      { call: { name: navigate.function.name, args: JSON.stringify({ url: 'https://unavailable.example' }) } },
      { call: { name: 'update_plan', args: JSON.stringify({ steps: [{ title: 'Update and browse', status: 'completed' }] }) } },
      { text: 'The work is complete.' }
    ]
    const { run } = setup(2048, [WRITE, navigate], async (name, args) => {
      if (name.endsWith('browser_navigate') && args.url === 'https://unavailable.example')
        return { text: 'Tool error: timed out', images: [] }
      if (name.endsWith('write')) return {
        text: 'written', images: [], fileChange: { path: String(args.path), diff: '+done' }
      }
      return { text: 'Page opened', images: [] }
    })

    const events = await run()

    expect(events.filter((event) => event.type === 'tool_result' && event.tool === 'browser_navigate')
      .map((event) => event.type === 'tool_result' ? { ok: event.ok, args: event.args } : null))
      .toEqual([
        { ok: true, args: { url: 'https://example.com/report?token=hidden' } },
        { ok: false, args: { url: 'https://unavailable.example' } }
      ])
    expect(doneOf(events).stats?.receipt).toEqual({
      files: ['/work/report.md'],
      pages: ['https://example.com/report'],
      failures: ['srv → browser_navigate: Tool error: timed out']
    })
  })

  it('asks again with a larger reply cap when a tool call is cut off, and runs the call it gets', async () => {
    const full = JSON.stringify({ path: 'report.md', content: 'x'.repeat(200) })
    stand.script = [
      { call: { name: 'load_tools', args: JSON.stringify({ names: ['srv__write'] }) } },
      { call: { name: 'srv__write', args: full.slice(0, 90) }, finish: 'length' },
      { call: { name: 'srv__write', args: full } },
      { text: 'The file is written.' }
    ]
    const { written, run } = setup()

    const events = await run()

    expect(stand.requests.map((r) => r.max_completion_tokens)).toEqual([2048, 2048, 4096, 4096])
    expect(written).toEqual([{ path: 'report.md', content: 'x'.repeat(200) }])
    expect(doneOf(events).reason).toBe('final')
    expect(events.some((e) => e.type === 'agent_notice')).toBe(true)
  })

  it('runs none of a batch the server cut off after its first call, and asks again with a larger cap', async () => {
    const whole = JSON.stringify({ path: 'a.md', content: 'x'.repeat(100) })
    const plan = (status: string) =>
      JSON.stringify({ steps: [{ title: 'write the files', status }] })
    stand.script = [
      { call: { name: 'update_plan', args: plan('in-progress') } },
      { call: { name: 'load_tools', args: JSON.stringify({ names: ['srv__write'] }) } },
      // One whole call, then a second that was cut off right after its name.
      {
        calls: [
          { name: 'srv__write', args: whole },
          { name: 'srv__write', args: '' }
        ],
        finish: 'length'
      },
      { call: { name: 'srv__write', args: whole } },
      { call: { name: 'update_plan', args: plan('completed') } },
      { text: 'Written.' }
    ]
    const { written, run } = setup()

    const events = await run()

    expect(stand.requests.map((r) => r.max_completion_tokens)).toEqual([2048, 2048, 2048, 4096, 4096, 4096])
    // Only the call of the complete retry ran, once.
    expect(written).toHaveLength(1)
    expect(doneOf(events).reason).toBe('final')
  })

  it('does not take an empty reply for an answer', async () => {
    stand.script = [{ empty: true }, { text: 'Here is the answer.' }]
    const { run } = setup()

    const events = await run()

    expect(stand.requests).toHaveLength(2)
    const texts = events.filter((e) => e.type === 'assistant_text')
    expect(texts).toEqual([{ type: 'assistant_text', text: 'Here is the answer.' }])
    expect(doneOf(events).reason).toBe('final')
  })

  it('retries a request that went silent and finishes the turn', async () => {
    stand.script = [{ hang: true }, { text: 'Back again.' }]
    const { client, run } = setup()
    client.setStallTimeoutSeconds(0.2)

    const events = await run()

    expect(stand.requests).toHaveLength(2)
    expect(events.some((e) => e.type === 'agent_retry')).toBe(true)
    expect(doneOf(events).reason).toBe('final')
  })

  it('stops a reply that keeps repeating itself, retries once, and ends the turn with that reason', async () => {
    stand.script = [{ loop: true }, { loop: true }]
    const { run } = setup()

    const events = await run()

    expect(stand.requests).toHaveLength(2)
    expect(doneOf(events).reason).toBe('repetition')
    expect(events.filter((e) => e.type === 'error')).toEqual([])
  })
})
