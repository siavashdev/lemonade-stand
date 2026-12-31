import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Agent } from '../src/main/agent/loop'
import { LemonadeClient } from '../src/main/lemonade/client'
import { addressScope, isPrivateIp } from '../src/main/servers/address'
import { detectServer } from '../src/main/servers/detect'
import { parseContextOverflow } from '../src/main/lemonade/models'
import type { AgentEvent } from '../src/shared/types'
import { READ } from './helpers/scripted-agent'

// Stand-ins for model servers other than Lemonade, shaped like llama.cpp and
// Ollama answer, with the real LemonadeClient talking to them.

type Body = Record<string, unknown>

interface Reply {
  status?: number
  json?: unknown
  text?: string
  /** Streamed as chat completion chunks. */
  deltas?: Body[]
  finish?: string
  pull?: (response: ServerResponse) => void
}

interface Stub {
  url: string
  requests: { method: string; path: string; body: Body }[]
}

const servers: Server[] = []

async function serve(handler: (method: string, path: string, body: Body) => Reply): Promise<Stub> {
  const stub: Stub = { url: '', requests: [] }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = (raw ? JSON.parse(raw) : {}) as Body
      const method = req.method ?? 'GET'
      const path = req.url ?? '/'
      stub.requests.push({ method, path, body })
      const reply = handler(method, path, body)
      if (reply.pull) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        reply.pull(res)
        return
      }
      if (reply.deltas) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const chunk = (delta: Body, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'test',
            choices: [{ index: 0, delta, finish_reason: finish }]
          })}\n\n`
        res.write(chunk({ role: 'assistant' }, null))
        for (const delta of reply.deltas) res.write(chunk(delta, null))
        res.write(chunk({}, reply.finish ?? 'stop'))
        res.end('data: [DONE]\n\n')
        return
      }
      const isText = reply.text !== undefined
      res.writeHead(reply.status ?? 200, {
        'Content-Type': isText ? 'text/plain' : 'application/json'
      })
      res.end(isText ? reply.text : JSON.stringify(reply.json ?? {}))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return stub
}

const notFound: Reply = { status: 404, json: { error: 'not found' } }
const said = (content: string): Reply => ({ deltas: [{ content }] })

const QWEN = '/models/Qwen3.5-4B.gguf'

function llamaCpp(
  options: { window?: number; chat?: (body: Body) => Reply } = {}
): Promise<Stub> {
  const meta = options.window ? { n_ctx: options.window, n_ctx_train: 262144 } : null
  return serve((method, path, body) => {
    if (method === 'GET' && path === '/') return { text: '<html>llama.cpp</html>' }
    if (method === 'GET' && path === '/v1/models') {
      return {
        json: {
          data: [
            { id: '/models/nomic-embed-text.gguf', meta },
            { id: QWEN, meta, architecture: { input_modalities: ['text', 'image'] } }
          ]
        }
      }
    }
    if (method === 'POST' && path === '/v1/chat/completions') {
      return options.chat?.(body) ?? said('hello')
    }
    return notFound
  })
}

function ollama(options: {
  window?: number
  chat?: (body: Body) => Reply
  pull?: (body: Body) => Reply
  deleteError?: string
  backupChat?: string
} = {}): Promise<Stub> {
  let loaded = false
  const models = [
    { name: 'nomic:latest', capabilities: ['embedding'] },
    { name: 'big:cloud', remote_host: 'https://ollama.com', capabilities: ['completion', 'tools'] },
    {
      name: 'qwen:4b',
      capabilities: ['completion', 'tools', 'thinking'],
      details: { context_length: 262144 }
    },
    ...(options.backupChat ? [{ name: options.backupChat, capabilities: ['completion'] }] : [])
  ]
  return serve((method, path, body) => {
    if (method === 'GET' && path === '/') return { text: 'Ollama is running' }
    if (method === 'GET' && path === '/api/tags') return { json: { models } }
    if (method === 'GET' && path === '/api/ps') {
      return { json: { models: loaded ? [{ name: 'qwen:4b', context_length: options.window ?? 4096 }] : [] } }
    }
    if (path === '/api/show') return { json: { model_info: { 'qwen.context_length': 262144 } } }
    if (method === 'POST' && path === '/api/pull' && options.pull) return options.pull(body)
    if (method === 'DELETE' && path === '/api/delete') {
      if (options.deleteError) return { status: 500, json: { error: options.deleteError } }
      const index = models.findIndex(({ name }) => name === body.model)
      if (index === -1) return notFound
      models.splice(index, 1)
      if (body.model === 'qwen:4b') loaded = false
      return { text: '' }
    }
    if (path === '/api/generate') {
      loaded = body.keep_alive !== 0
      return { json: { done: true } }
    }
    if (path === '/v1/chat/completions') {
      return options.chat?.(body) ?? { deltas: [{ reasoning: 'thinking it over' }, { content: 'hello' }] }
    }
    return notFound
  })
}

function connect(url: string, serverType: 'auto' | 'ollama' | 'openai' = 'auto'): LemonadeClient {
  const client = new LemonadeClient('http://127.0.0.1:1/api/v1', '', 'Lemonade-Model')
  client.setConnection(url, '', serverType)
  return client
}

const ask = [{ role: 'user' as const, content: 'hi' }]
const chats = (stub: Stub): Body[] =>
  stub.requests.filter((r) => r.path === '/v1/chat/completions').map((r) => r.body)

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
})

describe('detectServer()', () => {
  it('tells Lemonade, Ollama and other servers apart', async () => {
    // Lemonade also answers Ollama's root, so its health report decides.
    const lemonade = await serve((_method, path) =>
      path === '/api/v1/health'
        ? { json: { status: 'ok', all_models_loaded: [] } }
        : { text: 'Ollama is running' }
    )
    const other = await llamaCpp()
    expect(await detectServer(lemonade.url, {})).toEqual({
      kind: 'lemonade',
      baseUrl: `${lemonade.url}/api/v1`
    })
    expect(await detectServer(`${(await ollama()).url}/api/v1`, {})).toMatchObject({
      kind: 'ollama'
    })
    // An address left over from Lemonade still finds the server's /v1.
    expect(await detectServer(`${other.url}/api/v1`, {})).toEqual({
      kind: 'openai',
      baseUrl: `${other.url}/v1`
    })
  })

  it('leaves a server that refuses the key unidentified', async () => {
    const locked = await serve(() => ({ status: 401, json: { error: 'no' } }))
    expect(await detectServer(locked.url, {})).toBeNull()
    expect(await detectServer('http://127.0.0.1:1', {})).toBeNull()
  })
})

describe('server addresses', () => {
  it('counts loopback, private and Tailscale addresses as private', () => {
    const inside = [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.5',
      '100.100.1.1',
      '::1',
      'fd7a::1',
      '::ffff:c0a8:1'
    ]
    for (const ip of inside) expect(isPrivateIp(ip), ip).toBe(true)
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', '::ffff:8.8.8.8']) {
      expect(isPrivateIp(ip), ip).toBe(false)
    }
  })

  it('judges a name by every address it has', async () => {
    const scope = (addresses: string[]): Promise<string> =>
      addressScope('http://box.example/v1', async () => addresses)
    expect(await scope(['10.0.0.2'])).toBe('private')
    expect(await scope(['10.0.0.2', '8.8.8.8'])).toBe('public')
    expect(await scope([])).toBe('unknown')
  })

  it('sends nothing to a public address', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    const client = connect('http://203.0.113.5/v1', 'openai')
    expect((await client.serverInfo()).blocked).toMatch(/public address/)
    expect(await client.health()).toBe(false)
    expect(await client.listModels()).toEqual([])
    await expect(client.chat(ask, [])).rejects.toThrow(/public address/)
    const ollamaClient = connect('http://203.0.113.5/v1', 'ollama')
    await expect(ollamaClient.startDownload('qwen3.5:4b')).rejects.toThrow(/public address/)
    expect(await ollamaClient.deleteModel('qwen3.5:4b', 'ollama')).toMatchObject({
      ok: false, error: expect.stringContaining('public address')
    })
    expect(fetched).not.toHaveBeenCalled()
  })
})

describe('Ollama downloads', () => {
  it('streams progress across layers, then finishes and allows the job to be cleared', async () => {
    let response: ServerResponse | undefined
    const stub = await ollama({ pull: () => ({ pull: (res) => {
      response = res
      res.write('{"status":"pulling","digest":"a","total":100,"com')
      res.write('pleted":50}\n{"status":"pulling","digest":"b","total":20,"completed":10}\n')
    } }) })
    const client = connect(stub.url)
    const model = 'hf.co/example/model:Q4_K_M'
    const { id } = await client.startDownload(model)
    await vi.waitFor(async () => expect(await client.listDownloads()).toMatchObject([
      { id, modelName: model, bytesDownloaded: 60, bytesTotal: 120, percent: 50, running: true }
    ]))
    await client.startDownload(model)
    expect(stub.requests.filter((request) => request.path === '/api/pull')).toMatchObject([
      { method: 'POST', body: { model, stream: true } }
    ])

    response?.end('{"status":"success"}')
    await vi.waitFor(async () => expect(await client.listDownloads()).toMatchObject([
      { id, status: 'completed', percent: 100, complete: true, running: false }
    ]))
    await client.controlDownload(id, 'remove')
    expect(await client.listDownloads()).toEqual([])
  })

  it('surfaces in-stream errors and truncated pulls as failed jobs', async () => {
    const stub = await ollama({ pull: ({ model }) => ({
      pull: (res) => res.end(model === 'missing'
        ? '{"error":"pull model manifest: file does not exist"}\n'
        : '{"status":"verifying sha256 digest"}\n')
    }) })
    const client = connect(stub.url)
    await expect(client.startDownload('https://hf.co/example/model')).rejects.toThrow(/not a URL/)
    await client.startDownload('missing')
    await client.startDownload('truncated')
    await vi.waitFor(async () => expect(await client.listDownloads()).toMatchObject([
      { modelName: 'missing', status: 'error', running: false, error: expect.stringContaining('does not exist') },
      { modelName: 'truncated', status: 'error', running: false, error: expect.stringContaining('without reporting success') }
    ]))
  })

  it('closes active requests on cancel or server change without leaving stale jobs', async () => {
    const closed = vi.fn()
    const stub = await ollama({ pull: () => ({ pull: (res) => {
      res.on('close', closed)
      res.write('{"status":"pulling","digest":"a","total":100,"completed":10}\n')
    } }) })
    const client = connect(stub.url)
    const { id } = await client.startDownload('first')
    await vi.waitFor(async () => expect(await client.listDownloads()).toMatchObject([{ percent: 10 }]))
    await client.controlDownload(id, 'cancel')
    await client.controlDownload(id, 'remove')
    expect(await client.listDownloads()).toEqual([])
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1))

    await client.startDownload('next')
    await vi.waitFor(async () => expect(await client.listDownloads()).toMatchObject([{ percent: 10 }]))
    client.setConnection((await llamaCpp()).url, '', 'openai')
    expect(await client.listDownloads()).toEqual([])
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(2))
  })
})

describe('model deletion', () => {
  it('deletes only the requested Ollama tag and reselects an active chat model when needed', async () => {
    const stub = await ollama({ backupChat: 'backup:latest' })
    const client = connect(stub.url)
    expect(await client.getContextInfo()).toMatchObject({ model: 'qwen:4b' })

    expect(await client.deleteModel('qwen:4b', 'ollama')).toEqual({ ok: true })
    expect(await client.listModels()).toMatchObject([
      { id: 'nomic:latest', active: false },
      { id: 'backup:latest', active: true }
    ])
    expect(await client.getContextInfo()).toMatchObject({ model: 'backup:latest' })
    expect(stub.requests.filter((r) => r.path === '/api/delete')).toEqual([
      { method: 'DELETE', path: '/api/delete', body: { model: 'qwen:4b' } }
    ])

    expect(await client.deleteModel('backup:latest', 'ollama')).toEqual({ ok: true })
    expect(await client.listModels()).toMatchObject([{ id: 'nomic:latest', active: false }])
    await expect(client.chat(ask, [])).rejects.toThrow(/no chat model/)
    expect(chats(stub)).toEqual([])
  })

  it('keeps the installed active model and surfaces the Ollama error if deletion fails', async () => {
    const client = connect((await ollama({ deleteError: 'storage is read-only' })).url)
    await client.listModels()

    expect(await client.deleteModel('qwen:4b', 'ollama')).toMatchObject({
      ok: false, error: expect.stringContaining('storage is read-only')
    })
    expect(client.activeModel).toBe('qwen:4b')
    expect(await client.listModels()).toContainEqual(expect.objectContaining({ id: 'qwen:4b', active: true }))
  })

  it('refuses to delete a tag while its untagged alias is being pulled', async () => {
    const stub = await ollama({ pull: () => ({ pull: (res) => res.write('{"status":"pulling"}\n') }) })
    const client = connect(stub.url)
    const job = await client.startDownload('nomic')

    expect(await client.deleteModel('nomic:latest', 'ollama')).toMatchObject({
      ok: false, error: expect.stringContaining('download')
    })
    expect(stub.requests.some((r) => r.path === '/api/delete')).toBe(false)
    await client.controlDownload(job.id, 'cancel')
  })

  it('rejects a stale server selection and keeps the existing Lemonade delete request', async () => {
    const stub = await serve((method, path) =>
      method === 'POST' && path === '/api/v1/delete' ? { text: '' } : notFound)
    const client = new LemonadeClient(`${stub.url}/api/v1`, '', 'Lemonade-Model')

    expect(await client.deleteModel('qwen:4b', 'ollama')).toMatchObject({
      ok: false, error: expect.stringContaining('server changed')
    })
    expect(stub.requests).toEqual([])
    expect(await client.deleteModel('Lemonade-Model', 'lemonade')).toEqual({ ok: true })
    expect(stub.requests).toEqual([
      { method: 'POST', path: '/api/v1/delete', body: { model_name: 'Lemonade-Model' } }
    ])
  })

  it('leaves model management to generic OpenAI-compatible servers', async () => {
    const stub = await llamaCpp()
    const client = connect(stub.url, 'openai')

    expect(await client.deleteModel(QWEN, 'openai')).toMatchObject({
      ok: false, error: expect.stringContaining('own tools')
    })
    expect(stub.requests).toEqual([])
  })
})

describe('an OpenAI-compatible server', () => {
  it('is recognised, with its chat model and context window', async () => {
    const stub = await llamaCpp({ window: 16384 })
    const client = connect(`${stub.url}/api/v1`)

    expect(await client.health()).toBe(true)
    expect(await client.serverInfo()).toEqual({ kind: 'openai', contextEditable: false })
    expect(await client.listModels()).toMatchObject([
      { name: 'nomic-embed-text.gguf', agentReady: false, active: false },
      { id: QWEN, name: 'Qwen3.5-4B.gguf', agentReady: true, toolsUnknown: true, active: true }
    ])
    expect(await client.getContextInfo()).toMatchObject({
      model: QWEN,
      contextSize: 16384,
      maxContextWindow: 262144,
      source: 'server'
    })
  })

  it('runs a tool call turn without any Lemonade request', async () => {
    const stub = await llamaCpp({
      window: 16384,
      chat: () => ({
        deltas: [
          {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }
            ]
          }
        ],
        finish: 'tool_calls'
      })
    })
    const client = connect(`${stub.url}/v1`)
    client.setEnableThinking(false)
    await client.serverInfo()
    stub.requests.length = 0

    const choice = await client.chat(ask, [
      { type: 'function', function: { name: 'read', parameters: {} } }
    ])

    expect(choice.message.tool_calls?.[0]).toMatchObject({ function: { name: 'read' } })
    expect(chats(stub)[0]).toMatchObject({
      model: QWEN,
      chat_template_kwargs: { enable_thinking: false }
    })
    expect(stub.requests.map((r) => r.path)).toEqual(['/v1/chat/completions'])
  })

  it('assumes a window when none is reported, and lets the user set it', async () => {
    const client = connect((await llamaCpp()).url)

    expect(await client.getContextInfo()).toMatchObject({ contextSize: 8192, source: 'default' })
    expect((await client.serverInfo()).contextEditable).toBe(true)
    expect(await client.setContextSize(32768)).toMatchObject({
      contextSize: 32768,
      source: 'override'
    })
  })

  it('believes the window named by an overflow error', async () => {
    const client = connect(
      (
        await llamaCpp({
          chat: () => ({
            status: 400,
            json: {
              error: {
                message:
                  'request (6010 tokens) exceeds the available context size (4096 tokens), try increasing it'
              }
            }
          })
        })
      ).url
    )

    await expect(client.chat(ask, [])).rejects.toThrow(/exceeds the available context size/)

    expect(await client.getContextInfo()).toMatchObject({ contextSize: 4096, source: 'server' })
  })

  it('drops the thinking switch for a model whose server refuses it', async () => {
    const stub = await llamaCpp({
      chat: (body) =>
        body.chat_template_kwargs
          ? { status: 400, json: { error: { message: 'unknown field' } } }
          : said('hello')
    })
    const client = connect(stub.url)
    client.setEnableThinking(false)

    expect((await client.chat(ask, [])).message.content).toBe('hello')
    await client.chat(ask, [])

    expect(chats(stub).map((body) => Boolean(body.chat_template_kwargs))).toEqual([
      true,
      false,
      false
    ])
  })
})

describe('agent tool use on another model server', () => {
  it.each([
    { kind: 'ollama', start: ollama, model: 'qwen:4b' },
    { kind: 'openai', start: llamaCpp, model: QWEN }
  ] as const)('detects $kind and completes a tool round trip', async ({ kind, start, model }) => {
    const call = (name: string, args: object, id: string): Reply => ({
      deltas: [{
        tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
      }],
      finish: 'tool_calls'
    })
    const args = { path: 'hello.txt' }
    const replies = [
      call('load_tools', { names: [READ.function.name] }, 'load'),
      call(READ.function.name, args, 'read'),
      said('The file says lemon.')
    ]
    const stub = await start({
      window: 16384,
      chat: () => replies.shift() ?? { status: 500, json: { error: 'unexpected chat request' } }
    })
    const client = connect(stub.url)
    expect((await client.serverInfo()).kind).toBe(kind)
    const callTool = vi.fn(async () => ({ text: 'lemon', images: [] }))
    const mcp = {
      getOpenAiTools: () => [READ],
      getToolSchema: () => READ.function.parameters,
      callTool
    }
    const agent = new Agent(client, mcp as never, 20, '', 0)
    agent.retryBackoffMs = [0, 0]
    const approve = vi.fn(async () => true)
    const events: AgentEvent[] = []

    await agent.run([{ role: 'user', content: 'Read hello.txt' }], (e) => events.push(e), approve)

    const requests = chats(stub)
    expect(requests.map((body) => body.model)).toEqual([model, model, model])
    expect(requests[1].tools).toContainEqual(READ)
    expect(approve).toHaveBeenCalledOnce()
    expect(callTool).toHaveBeenCalledExactlyOnceWith(READ.function.name, args, expect.any(Object))
    expect(requests[2].messages).toContainEqual({
      role: 'tool', tool_call_id: 'read', content: 'lemon'
    })
    expect(events).toContainEqual({ type: 'assistant_text', text: 'The file says lemon.' })
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'final' })
  })
})

describe("vLLM's overflow messages", () => {
  const limit = "This model's maximum context length is 4096 tokens. However, "

  it.each([
    [`${limit}your prompt contains at least 3585 input tokens, which exceeds the limit`, 3585],
    [`${limit}your prompt fills it with 4200 input tokens, leaving no room for output`, 4200],
    [`${limit}you requested 5000 tokens (4488 in the messages, 512 in the completion)`, 5000],
    // Only characters are counted here, so all that's known is that it didn't fit.
    [`${limit}your prompt contains 90000 characters (more than 65536 characters)`, 4097]
  ])('gives the window the server runs: %s', (message, requested) => {
    expect(parseContextOverflow(`400 ${message}`)).toEqual({ requested, available: 4096 })
  })
})

describe('Ollama', () => {
  it('offers local models only and loads one to learn its window', async () => {
    const stub = await ollama()
    const client = connect(stub.url)

    expect((await client.listModels()).map((m) => [m.id, m.agentReady])).toEqual([
      ['nomic:latest', false],
      ['qwen:4b', true]
    ])
    const budget = await client.checkBudget(ask, [])

    // A tenth of the window is left free: Ollama cuts off without saying so.
    expect(budget).toMatchObject({ contextSize: 4096, source: 'server' })
    expect(budget.budget).toBe(Math.floor(4096 * 0.9) - budget.reserve)
    expect(stub.requests.some((r) => r.path === '/api/generate')).toBe(true)
  })

  it('counts every digit, so that numbers do not slip past the window', async () => {
    const stub = await ollama()
    const client = connect(stub.url)
    const size = async (content: string): Promise<number> =>
      (await client.checkBudget([{ role: 'user', content }], [])).estimatedTokens
    const words = await size('a'.repeat(400))

    expect(await size('7'.repeat(400))).toBe(words + 300)
    // Image data is not text the model reads digit by digit.
    expect(await size(`data:image/png;base64,${'7'.repeat(378)}`)).toBe(words)
  })

  it('asks for no thinking the way Ollama understands', async () => {
    const stub = await ollama()
    const client = connect(stub.url)
    client.setEnableThinking(false)
    const thoughts: string[] = []

    await client.chat(ask, [], undefined, (delta) => thoughts.push(delta))

    expect(chats(stub)[0]).toMatchObject({ model: 'qwen:4b', reasoning_effort: 'none' })
    expect(chats(stub)[0]).not.toHaveProperty('chat_template_kwargs')
    expect(thoughts).toEqual(['thinking it over'])
  })

  it('loads and unloads a model', async () => {
    const stub = await ollama()
    const client = connect(stub.url)

    expect(await client.loadModel('qwen:4b')).toEqual({ ok: true })
    expect(await client.unloadModel('qwen:4b')).toEqual({ ok: true })

    expect(
      stub.requests.filter((r) => r.path === '/api/generate').map((r) => r.body.keep_alive)
    ).toEqual([undefined, 0])
  })

  it("keeps Lemonade's own model for when the user switches back", async () => {
    const client = connect((await ollama()).url)
    await client.listModels()
    expect(client.activeModel).toBe('qwen:4b')

    client.setConnection('http://127.0.0.1:1/api/v1', '', 'lemonade')

    expect(client.activeModel).toBe('Lemonade-Model')
    expect(client.modelSettings).toEqual({
      model: 'Lemonade-Model',
      serverModels: { ollama: 'qwen:4b' }
    })
  })
})
