import { vi, type Mock } from 'vitest'
import {
  Agent,
  type AgentOptions,
  type ApproveFn,
  type AskNapkinFn,
  type ProposePitcherFn,
  type SessionContext
} from '../../src/main/agent/loop'
import { InfluenceChannel } from '../../src/main/agent/influence'
import type { AgentEvent, ChatMessage } from '../../src/shared/types'

// A scripted stand-in for the model and the tool servers, for testing the agent loop
// without a server or a model. The test lists what the model will "say" next (a text
// reply, a tool call, a reply cut off by the output limit, an error) and the harness
// plays it back, recording every request the loop made so the test can check what the
// model was shown and with which options.

export interface ScriptedCall {
  name: string
  args?: unknown
  id?: string
}

export interface ScriptedReply {
  content?: string | null
  reasoning?: string
  calls?: ScriptedCall[]
  finish?: 'stop' | 'length' | 'tool_calls'
}

export interface ChatRequest {
  /** A snapshot: the loop keeps appending to the array it passed. */
  messages: Record<string, unknown>[]
  tools: { function: { name: string } }[]
  options?: { maxTokens?: number; enableThinking?: boolean }
}

export type Step =
  | ScriptedReply
  | Error
  | ((request: ChatRequest) => ScriptedReply | Promise<ScriptedReply>)

export const say = (content: string): ScriptedReply => ({ content })
export const calls = (...list: ScriptedCall[]): ScriptedReply => ({ content: null, calls: list })
export const call = (name: string, args: unknown = {}, id?: string): ScriptedReply =>
  calls({ name, args, id })
export const plan = (...steps: [string, 'pending' | 'in-progress' | 'completed'][]): ScriptedReply =>
  call('update_plan', { steps: steps.map(([title, status]) => ({ title, status })) })

export interface FakeTool {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export const tool = (
  name: string,
  properties: Record<string, unknown> = {},
  required: string[] = []
): FakeTool => ({
  type: 'function',
  function: { name, description: `${name} tool`, parameters: { type: 'object', properties, required } }
})

export const READ = tool('srv__read', { path: { type: 'string' }, max_length: { type: 'integer' } }, ['path'])
export const WRITE = tool('srv__write', { path: { type: 'string' }, content: { type: 'string' } }, ['path'])

export interface HarnessOptions {
  steps: Step[]
  tools?: FakeTool[]
  /** Existing loop tests exercise dispatch directly; set false to test lazy loading. */
  preloadTools?: boolean
  callTool?: (
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal }
  ) => Promise<{ text: string; images: never[] }>
  contextSize?: number
  replyCap?: number
  /** The prompt size the budget check reports; a function gets the messages. */
  estimatedTokens?: number | ((messages: unknown[]) => number)
  systemPrompt?: string
  maxSteps?: number
  compactThreshold?: number
  agentOptions?: AgentOptions
  history?: ChatMessage[]
  approve?: ApproveFn
  askNapkin?: AskNapkinFn
  proposePitcher?: ProposePitcherFn
  withInfluence?: boolean
  onLimit?: (steps: number) => Promise<boolean>
  signal?: AbortSignal
  /** The chat's mode and saved plan. */
  session?: SessionContext
  /** Names of the tools the fake server labels as read-only. */
  readOnly?: string[]
  /** Tools of the fake Documents server (part of `tools`). */
  documents?: FakeTool[]
}

export function harness(options: HarnessOptions) {
  const script = [...options.steps]
  const requests: ChatRequest[] = []
  const contextSize = options.contextSize ?? 32_768
  const tools = options.tools ?? []

  const chat = vi.fn(
    async (
      messages: Record<string, unknown>[],
      offered: { function: { name: string } }[],
      _signal?: AbortSignal,
      _onReasoning?: (delta: string) => void,
      chatOptions?: ChatRequest['options']
    ) => {
      if (options.preloadTools !== false && offered.length > 0) offered.push(...tools)
      const request: ChatRequest = {
        messages: JSON.parse(JSON.stringify(messages)),
        tools: JSON.parse(JSON.stringify(offered)),
        options: chatOptions
      }
      requests.push(request)
      const step = script.shift()
      if (step === undefined) throw new Error('script exhausted: the loop asked for another reply')
      if (step instanceof Error) throw step
      const reply = typeof step === 'function' ? await step(request) : step
      const toolCalls = reply.calls?.map((c, i) => ({
        id: c.id ?? `call-${requests.length}-${i}`,
        type: 'function',
        function: {
          name: c.name,
          arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {})
        }
      }))
      const message: Record<string, unknown> = {
        role: 'assistant',
        content: reply.content === undefined ? null : reply.content
      }
      if (toolCalls && toolCalls.length > 0) message.tool_calls = toolCalls
      if (reply.reasoning) message.reasoning_content = reply.reasoning
      const finish = reply.finish ?? (toolCalls && toolCalls.length > 0 ? 'tool_calls' : 'stop')
      return { message, finish_reason: finish }
    }
  )

  const summarize = vi.fn(async () => 'SUMMARY')
  const lemonade = {
    chat,
    summarize,
    replyCap: options.replyCap ?? 0,
    checkBudget: vi.fn(async (messages: unknown[]) => {
      const estimated =
        typeof options.estimatedTokens === 'function'
          ? options.estimatedTokens(messages)
          : (options.estimatedTokens ?? 10)
      return {
        estimatedTokens: estimated,
        contextSize,
        reserve: 512,
        budget: contextSize - 512,
        overflow: false,
        warn: false,
        source: 'server'
      }
    }),
    contextBreakdown: vi.fn(async () => ({}))
  }

  const callTool: Mock = vi.fn(options.callTool ?? (async () => ({ text: 'ok', images: [] })))
  const mcp = {
    getTools: () =>
      tools.map((t) => ({
        qualifiedName: t.function.name,
        serverId: t.function.name.split('__')[0],
        toolName: t.function.name.split('__').slice(1).join('__'),
        description: t.function.description
      })),
    getOpenAiTools: () => tools,
    documentTools: () => options.documents ?? [],
    getToolSchema: (name: string) => tools.find((t) => t.function.name === name)?.function.parameters,
    isReadOnlyTool: (name: string) => options.readOnly?.includes(name) ?? false,
    callTool
  }

  const agent = new Agent(
    lemonade as never,
    mcp as never,
    options.maxSteps ?? 50,
    options.systemPrompt ?? '',
    options.compactThreshold ?? 0,
    options.agentOptions
  )
  agent.retryBackoffMs = [0, 0]

  const events: AgentEvent[] = []
  const history: ChatMessage[] = options.history ?? [{ role: 'user', content: 'go' }]
  const influence = new InfluenceChannel()
  const approve: ApproveFn = options.approve ?? (async () => true)

  const run = (onCheckpoint?: (messages: ChatMessage[]) => void): Promise<void> =>
    agent.run(
      history,
      (e) => events.push(e),
      approve,
      options.signal,
      options.onLimit,
      options.askNapkin,
      options.proposePitcher,
      options.withInfluence ? influence : undefined,
      { onCheckpoint },
      options.session
    )

  return {
    agent,
    events,
    history,
    chat,
    callTool,
    summarize,
    lemonade,
    influence,
    requests,
    run,
    /** Events of one type. */
    of: <T extends AgentEvent['type']>(type: T): Extract<AgentEvent, { type: T }>[] =>
      events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type),
    /** The turn's closing `done` event. */
    done: (): Extract<AgentEvent, { type: 'done' }> => {
      const done = events.filter((e) => e.type === 'done')
      if (done.length !== 1) throw new Error(`expected exactly one done event, got ${done.length}`)
      return done[0] as Extract<AgentEvent, { type: 'done' }>
    },
    /** The history the renderer is told to keep. */
    synced: (): ChatMessage[] => {
      const sync = events.filter((e) => e.type === 'history_sync')
      if (sync.length !== 1) throw new Error(`expected exactly one history_sync, got ${sync.length}`)
      return (sync[0] as Extract<AgentEvent, { type: 'history_sync' }>).messages
    },
    /** Texts of the user-role notes the loop added to the conversation. */
    notes: (): string[] =>
      history
        .filter((m) => m.role === 'user' && typeof m.content === 'string')
        .map((m) => m.content as string)
        .filter((t) => t.startsWith('[Lemonade Stand note'))
  }
}

export type Harness = ReturnType<typeof harness>
