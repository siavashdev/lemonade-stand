import OpenAI, { toFile } from 'openai'
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from 'openai/resources/chat/completions'
import type {
  ContextBreakdown,
  ContextInfo,
  DownloadJob,
  ModelInfo,
  ServerActivity
} from '@shared/types'
import { SERVER_NAMES, type ServerInfo, type ServerKind, type ServerType } from '@shared/servers'
import { addressScope, blockedAddressMessage, type AddressScope } from '../servers/address'
import { baseUrlFor, detectServer, type Detected } from '../servers/detect'
import { ollamaAdapter } from '../servers/ollama'
import { openAiAdapter } from '../servers/openai'
import type { ContextWindow, ServerAdapter, ServerModel } from '../servers/types'
import {
  collectionStatus,
  describeCollectionNotReady,
  isCollectionReady,
  modelTypeFromLabels,
  parseCollectionError,
  parseContextOverflow,
  pickDownloadedModel,
  type CollectionStatus,
  type ModelsEntry
} from './models'
import { InferenceTracker } from './inference'
import { isBasePromptMessage } from '../agent/prompt'
import { RepetitionError, StallError } from './errors'
import { RepetitionWatch } from './repetition'
import { renderTranscript } from './transcript'

/** Options for one chat completion that override the client's settings for that
 * call only. The agent uses them to raise the reply cap after a truncated reply
 * or to switch thinking off for a retry, without touching the shared settings
 * (several conversations can be running at once). */
export interface ChatOptions {
  /** Reply cap in tokens for this call. 0 means no cap. */
  maxTokens?: number
  enableThinking?: boolean
  /** Stream only user-facing text, excluding inline <think> blocks. */
  onTextDelta?: (delta: string) => void
}

// What a summary must contain. Kept short: the summary replaces older messages in a
// window that is already tight.
const SUMMARY_SYSTEM_PROMPT =
  'You compress an agent conversation so it can continue inside a limited context window. ' +
  'Write a structured summary with exactly these sections, each a short list, and write ' +
  '"(none)" for an empty one:\n' +
  'Goal: what the user wants, in one or two sentences.\n' +
  'Rules and constraints: the user\'s instructions, formats and fallback rules that still apply ' +
  '(copy short ones word for word).\n' +
  'Done: what is finished, with exact file names, paths, IDs, counts and results.\n' +
  'In progress: what was being done right now and its exact state.\n' +
  'Next steps: what to do next, in order.\n' +
  'Facts and identifiers: exact paths, URLs, IDs, names, numbers and values needed again.\n' +
  'Problems already tried: approaches that failed and why, so they are not repeated.\n' +
  'Keep every identifier exactly as written. No preamble, no title, no commentary. Stay under ' +
  '600 words.'

// A request that produces nothing for this long is treated as stuck. The wait for
// the first token grows with the prompt, since reading a long prompt on weak
// hardware takes minutes.
const DEFAULT_STALL_SECONDS = 180
const FIRST_TOKEN_BASE_SECONDS = 120
const FIRST_TOKEN_MAX_SECONDS = 900
// Share of the context window kept free for the reply, at most.
const MAX_RESERVE_SHARE = 0.25
// Fallback context window used only when no override is configured and the
// server can't be reached to report the loaded model's runtime context.
const DEFAULT_CONTEXT_SIZE = 4096

// Context size a model is loaded with when the caller doesn't pick one. 8192 is
// the smallest power-of-two that fits the tool-heavy agent prompt (~4.3K) AND
// leaves room to generate a file, so it avoids the common overflow error while
// staying memory-frugal. Every LLM this server ships supports far more.
export const DEFAULT_LOAD_CONTEXT = 8192

// Window assumed for a server that doesn't report one. Ollama's own default is
// 4096; other servers are usually started with more.
const DEFAULT_OPENAI_CONTEXT = 8192
// How long a window read from a server other than Lemonade is trusted.
const SERVER_CONTEXT_TTL_MS = 30_000
// Ollama cuts an over-long conversation short without saying so, and the token
// estimate is rough, so part of its window is left unused.
const OLLAMA_WINDOW_SHARE = 0.9

// How long a "this Omni collection is fully downloaded" check stays trusted
// before chat() asks the server again.
const COLLECTION_READY_TTL_MS = 30_000

// How long the downloaded TTS / speech-to-text model picked for a feature is
// reused before the server's model list is consulted again.
const AUDIO_MODEL_TTL_MS = 5 * 60_000

// Shape (subset) of lemond's /health response we rely on for context info.
interface HealthModel {
  model_name?: string
  type?: string
  max_context_window?: number
  recipe_options?: { ctx_size?: number }
  loaded?: boolean
  is_busy?: boolean
  is_streaming?: boolean
}
interface HealthResponse {
  model_loaded?: string
  all_models_loaded?: HealthModel[]
}

// Shape (subset) of a Lemonade /downloads job snapshot. Byte totals come under
// several aliases depending on server version; we read the most complete one.
interface DownloadEntry {
  id?: string
  model_name?: string
  status?: string
  running?: boolean
  file_index?: number
  total_files?: number
  bytes_total?: number
  total_download_size?: number
  cumulative_bytes_downloaded?: number
  overall_bytes_downloaded?: number
  bytes_downloaded?: number
  percent?: number
  complete?: boolean
  error?: string
}

// Result of comparing an outgoing request against the model's context budget.
export interface ContextBudget {
  estimatedTokens: number
  /** Effective context window (tokens). */
  contextSize: number
  /** Tokens reserved for the reply. */
  reserve: number
  /** Usable prompt tokens = contextSize - reserve. */
  budget: number
  /** true when the estimate exceeds the usable budget (request should not be sent). */
  overflow: boolean
  /** true when the estimate is close to the budget but not yet over it. */
  warn: boolean
  source: ContextInfo['source']
}

/** What to leave out of a second try at a request a server refused. */
interface Without {
  images?: boolean
  thinkingSwitch?: boolean
}

interface ServerContext {
  model: string
  size: number
  source: ContextInfo['source']
  max?: number
  /** The server said so, as opposed to a saved or assumed size. */
  reported: boolean
  at: number
}

function toModelInfo(model: ServerModel, active: string): ModelInfo {
  const labels = [
    ...(model.tools ? ['tool-calling'] : []),
    ...(model.vision ? ['vision'] : []),
    ...(model.thinking ? ['reasoning'] : [])
  ]
  return {
    id: model.id,
    name: model.name,
    type: model.chat ? 'llm' : 'other',
    labels,
    maxContextWindow: model.maxContextWindow,
    sizeGb: model.sizeGb,
    downloaded: true,
    loaded: model.loaded ?? model.id === active,
    agentReady: model.chat && model.tools !== false,
    toolsUnknown: model.chat && model.tools === undefined,
    omni: false,
    active: model.id === active
  }
}

// Whether any message carries an inline image part (multimodal content array).
// Used to skip the vision-capability lookup entirely for the common all-text case.
function messagesHaveImages(messages: ChatCompletionMessageParam[]): boolean {
  return messages.some(
    (m) =>
      Array.isArray(m.content) &&
      m.content.some((part) => (part as { type?: string }).type === 'image_url')
  )
}

// Replace a message's inline image parts with a short text note, flattening the
// content back to a plain string. Sent to text-only models so the request stays
// valid (no "image input is not supported" 500) while the model is still told an
// image was attached and why it can't see it. Non-multimodal messages pass through.
function stripImageContent(message: ChatCompletionMessageParam): ChatCompletionMessageParam {
  if (!Array.isArray(message.content)) return message
  let removed = 0
  const texts: string[] = []
  for (const part of message.content) {
    if ((part as { type?: string }).type === 'image_url') removed++
    else if ((part as { type?: string }).type === 'text')
      texts.push((part as { text: string }).text)
  }
  if (removed === 0) return message
  const note =
    `[${removed} image attachment${removed === 1 ? '' : 's'} omitted: the current model can't ` +
    `view images. Load a vision-capable model to analyze pictures.]`
  const body = texts.filter(Boolean).join('\n')
  const content = (body ? `${body}\n\n` : '') + note
  return { ...message, content } as ChatCompletionMessageParam
}

// Many chat templates (Qwen3.x and others) raise "System message must be at the
// beginning" unless there is at most one system message and it comes first.
// Compaction pins a summary and plan as extra system messages, so fold every
// system message into a single leading one before the request goes out.
export function mergeSystemMessages(
  messages: ChatCompletionMessageParam[]
): ChatCompletionMessageParam[] {
  const system = messages.filter((m) => m.role === 'system')
  if (system.length === 0 || (system.length === 1 && messages[0].role === 'system')) return messages
  const text = (m: ChatCompletionMessageParam): string =>
    typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
  const merged: ChatCompletionMessageParam = {
    role: 'system',
    content: system.map(text).join('\n\n')
  }
  return [merged, ...messages.filter((m) => m.role !== 'system')]
}

// Thin wrapper over the OpenAI SDK pointed at a running lemond. Lemonade
// implements the OpenAI-compatible surface under /api/v1, so the stock SDK
// works unchanged; we only supply baseURL + (optional) apiKey.
export class LemonadeClient {
  private client: OpenAI
  private model: string
  private baseURL: string
  private apiKey: string
  private contextOverride?: number
  private completionReserve: number
  // Hard cap on the reply length (max_completion_tokens). Bounds runaway
  // reasoning/output. 0 = no cap (server default).
  private maxCompletionTokens: number
  // Whether reasoning models may think before answering. When false, chat()
  // asks the chat template to skip the thinking phase.
  private enableThinking: boolean
  // Cached server-reported context size, so we don't refetch every step. Only a
  // successful lookup is cached; failures fall back and retry next turn.
  private cachedServerContext?: number
  // Cached model max context window from the last successful /health lookup.
  private cachedMaxContext?: number
  // The downloaded TTS / speech-to-text model last picked for a feature, reused
  // for a few minutes so each spoken reply or dictation doesn't re-list the
  // server's models. Keeps a stale/renamed configured id from silently breaking
  // the feature, without ever picking a model the server would have to download.
  private resolvedAudioModels = new Map<'tts' | 'stt', { id: string; at: number }>()
  // Which model ids are Omni collections (true) or ordinary models (false), as
  // learned from /models/{id}. chat() only needs to vet collections, so ordinary
  // models are looked up once and then skipped.
  private collectionKinds = new Map<string, boolean>()
  // When each Omni collection was last confirmed fully downloaded, so a chat
  // turn doesn't re-check on every agent step.
  private collectionReadyAt = new Map<string, number>()
  // Cached per-model vision capability (id -> supports image input), populated
  // whenever listModels() runs. Lets chat() strip inline images before sending
  // them to a text-only model, which would otherwise 500 with "image input is
  // not supported" and abort the whole turn.
  private visionCapable = new Map<string, boolean>()
  /** The chat requests this app makes, reported to the Monitoring view. */
  readonly inference = new InferenceTracker()
  // Context size to request when the user switches models. This starts with the
  // saved setting and follows successful context edits, while budgeting itself
  // still uses the server's runtime value after a load.
  private preferredContextSize?: number
  // A newer model load (or a server change) cancels the older one. In
  // particular, a slow startup Omni pull must not switch the model back after
  // the user has already selected another model.
  private activeLoad: AbortController | null = null
  // Controllers of the chat streams currently in flight, so a force stop can
  // drop their sockets even when the turn that started them has been orphaned.
  private readonly liveStreams = new Set<AbortController>()
  // Seconds without any output before a chat request is abandoned (0 = never).
  private stallSeconds = DEFAULT_STALL_SECONDS
  // Which kind of server this is. Lemonade unless another kind is recognised;
  // `adapter` is set exactly when it is something else.
  private serverType: ServerType = 'lemonade'
  private kind: ServerKind = 'lemonade'
  private adapter: ServerAdapter | null = null
  // The address as given. Requests go to `baseURL`, which may differ.
  private address: string
  private settled = true
  private settling: Promise<void> | null = null
  private generation = 0
  // Why a server that isn't Lemonade is not being used.
  private blocked: string | null = null
  // Whether the server at this address has ever been identified.
  private identified = false
  // The chat model last used with each kind of server.
  private models: Partial<Record<ServerKind, string>> = {}
  private modelChecked = false
  private serverContext?: ServerContext
  private manualContext?: number
  // Models whose server refused the request to turn thinking off.
  private readonly noThinkingSwitch = new Set<string>()

  constructor(
    baseURL: string,
    apiKey: string,
    model: string,
    contextOverride?: number,
    completionReserve = 512,
    maxCompletionTokens = 0,
    enableThinking = true
  ) {
    this.client = new OpenAI({
      baseURL,
      // The SDK requires a non-empty key even when the server doesn't enforce
      // one; send a placeholder so unauthenticated local servers still work.
      apiKey: apiKey || 'lemonade'
    })
    this.model = model
    this.baseURL = baseURL
    this.address = baseURL
    this.apiKey = apiKey
    this.contextOverride = contextOverride && contextOverride > 0 ? contextOverride : undefined
    this.preferredContextSize = this.contextOverride
    this.completionReserve = completionReserve
    this.maxCompletionTokens = maxCompletionTokens > 0 ? maxCompletionTokens : 0
    this.enableThinking = enableThinking
  }

  /** Whether the model is allowed to think before answering. */
  get thinkingEnabled(): boolean {
    return this.enableThinking
  }

  /** Turn model thinking on or off live (no server reload). Takes effect on the
   * next chat completion. */
  setEnableThinking(enabled: boolean): void {
    this.enableThinking = Boolean(enabled)
  }

  /** The current reply-length cap (max_completion_tokens); 0 means no cap. */
  get replyCap(): number {
    return this.maxCompletionTokens
  }

  /** Update the reply-length cap live (no server reload needed). A value <= 0
   * disables the cap. Takes effect on the next chat completion. */
  setMaxCompletionTokens(tokens: number): void {
    this.maxCompletionTokens = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0
  }

  /** Seconds a request may stay silent before it is abandoned; 0 turns it off. */
  get stallTimeoutSeconds(): number {
    return this.stallSeconds
  }

  setStallTimeoutSeconds(seconds: number): void {
    this.stallSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  }

  /** Tokens to hold back for the reply when budgeting the prompt. When a reply
   * cap is set we must reserve at least that many, so the preflight leaves room
   * for the full capped reply instead of letting it overflow the window. */
  private get effectiveReserve(): number {
    return this.maxCompletionTokens > 0
      ? Math.max(this.completionReserve, this.maxCompletionTokens)
      : this.completionReserve
  }

  /** The reserve for a window of `contextSize` tokens: a large reply cap must not
   * starve a small context of room for the prompt. */
  private reserveFor(contextSize: number): number {
    if (!Number.isFinite(contextSize) || contextSize <= 0) return this.effectiveReserve
    return Math.min(this.effectiveReserve, Math.floor(contextSize * MAX_RESERVE_SHARE))
  }

  /** The id of the model currently configured as the agent's chat model. */
  get activeModel(): string {
    return this.model
  }

  /** The server this client targets (the URL requests go to, and the API key),
   * surfaced so the UI can show and edit the active connection. */
  get connection(): { baseUrl: string; apiKey: string } {
    return { baseUrl: this.baseURL, apiKey: this.apiKey }
  }

  /** The address and server type as they were chosen. */
  get configured(): { address: string; serverType: ServerType; manualContextSize?: number } {
    return {
      address: this.address,
      serverType: this.serverType,
      manualContextSize: this.manualContext
    }
  }

  /** The kind of server last recognised, without asking it. */
  get serverKind(): ServerKind {
    return this.kind
  }

  /** What kind of server this is, asking it first if that isn't settled. */
  async serverInfo(): Promise<ServerInfo> {
    await this.ensureServer()
    // Whether the size can be edited depends on whether the server reports one.
    if (this.adapter && !this.blocked) await this.readServerContext()
    return {
      kind: this.kind,
      contextEditable:
        !this.adapter || (this.kind === 'openai' && !this.serverContext?.reported),
      ...(this.blocked ? { blocked: this.blocked } : {})
    }
  }

  /** The chat model of each kind of server, in the shape settings.json keeps it. */
  get modelSettings(): {
    model: string
    serverModels: Partial<Record<'ollama' | 'openai', string>>
  } {
    const { lemonade = '', ...others } = { ...this.models, [this.kind]: this.model }
    return { model: lemonade, serverModels: others }
  }

  restoreServerModels(saved: Partial<Record<'ollama' | 'openai', string>> = {}): void {
    this.models = { ...saved, ...this.models }
  }

  /** The context size the user gave for a server that doesn't report one. */
  setManualContextSize(size: number | undefined): void {
    this.manualContext = size && size > 0 ? Math.floor(size) : undefined
    this.serverContext = undefined
  }

  /**
   * Repoint this client at a different server. Recreates the OpenAI client with
   * the new base URL / key and clears every server-derived cache so nothing from
   * the old server leaks across (context sizes, resolved TTS and transcription
   * model ids, Omni collection state). Callers persist the choice and re-probe
   * health.
   */
  setConnection(address: string, apiKey: string, serverType: ServerType = this.serverType): void {
    this.activeLoad?.abort()
    this.activeLoad = null
    this.generation++
    if (address !== this.address) this.manualContext = undefined
    this.address = address
    this.apiKey = apiKey
    this.serverType = serverType
    this.settled = serverType === 'lemonade'
    this.settling = null
    this.blocked = null
    this.identified = false
    this.useKind('lemonade')
    this.clearServerState()
    this.useBaseUrl(serverType === 'auto' ? baseUrlFor('lemonade', address) : baseUrlFor(serverType, address))
  }

  private clearServerState(): void {
    this.cachedServerContext = undefined
    this.cachedMaxContext = undefined
    this.serverContext = undefined
    this.modelChecked = false
    this.noThinkingSwitch.clear()
    this.resolvedAudioModels.clear()
    this.collectionKinds.clear()
    this.collectionReadyAt.clear()
    this.visionCapable.clear()
  }

  private useKind(kind: ServerKind): void {
    if (kind === this.kind) return
    this.models[this.kind] = this.model
    this.kind = kind
    this.model = this.models[kind] ?? ''
    this.clearServerState()
  }

  private useBaseUrl(baseUrl: string): void {
    this.adapter?.downloads?.abortAll()
    this.baseURL = baseUrl
    this.client = new OpenAI({ baseURL: baseUrl, apiKey: this.apiKey || 'lemonade' })
    const connection = { baseUrl, headers: this.authHeaders() }
    this.adapter =
      this.kind === 'ollama'
        ? ollamaAdapter(connection)
        : this.kind === 'openai'
          ? openAiAdapter(connection)
          : null
  }

  /** Settle which kind of server this is. Every request path waits for it. */
  private ensureServer(): Promise<void> {
    if (this.settled) return Promise.resolve()
    if (!this.settling) {
      const run: Promise<void> = this.settleServer().finally(() => {
        if (this.settling === run) this.settling = null
      })
      this.settling = run
    }
    return this.settling
  }

  private async settleServer(): Promise<void> {
    const { generation, address, serverType } = this
    const found: Detected | null =
      serverType === 'auto'
        ? await detectServer(address, this.authHeaders())
        : { kind: serverType, baseUrl: baseUrlFor(serverType, address) }
    const scope: AddressScope =
      found?.kind === 'lemonade' ? 'private' : await addressScope(address)
    if (generation !== this.generation) return
    if (!found) {
      // Not identified: carry on with what was last known, and look again next time.
      if (!this.identified) {
        this.blocked =
          scope === 'public'
            ? `Couldn't confirm that ${address} is a Lemonade server, and only Lemonade is used ` +
              "at public addresses. Check that it's running, or choose the server type Lemonade."
            : null
      }
      return
    }
    this.identified = true
    if (found.kind !== this.kind || found.baseUrl !== this.baseURL) {
      this.useKind(found.kind)
      this.useBaseUrl(found.baseUrl)
      console.info(`[server] ${SERVER_NAMES[found.kind]} at ${found.baseUrl}`)
    }
    this.blocked =
      found.kind !== 'lemonade' && scope !== 'private' ? blockedAddressMessage(address, scope) : null
    // A name that couldn't be looked up is tried again.
    this.settled = found.kind === 'lemonade' || scope !== 'unknown'
    if (this.blocked) console.warn(`[server] ${this.blocked}`)
  }

  private assertAllowed(): void {
    if (this.blocked) throw new Error(this.blocked)
  }

  /**
   * Build the headers for our raw `/health` probes. The OpenAI SDK attaches the
   * key to chat/model calls for us, but these hand-rolled `fetch`es don't go
   * through it, so we must send `Authorization` ourselves , otherwise a server
   * launched with an API key answers /health with 401 and the app looks offline.
   */
  private authHeaders(): Record<string, string> {
    return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}
  }

  /**
   * Probe the server: Lemonade's `/health`, or the model list of any other kind.
   * Returns true only on a 2xx response within the timeout; any network error
   * (server not running) or non-2xx status resolves to false rather than
   * throwing, so callers can render a simple online/offline indicator.
   */
  async health(timeoutMs = 3000): Promise<boolean> {
    await this.ensureServer()
    if (this.blocked) return false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let online = false
    try {
      const response = await fetch(`${this.baseURL}${this.adapter ? '/models' : '/health'}`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: controller.signal
      })
      online = response.ok
    } catch {
      // Not running.
    } finally {
      clearTimeout(timer)
    }
    // Something else may be at this address when it comes back.
    if (!online && this.serverType === 'auto') this.settled = false
    return online
  }

  /**
   * Fetch the /health payload and pick out the entry for this chat model (or the
   * server's currently loaded LLM). This is where the *runtime* context size
   * lives: `recipe_options.ctx_size` is what the model was actually loaded with,
   * which can be smaller than the model's advertised `max_context_window`.
   */
  private async fetchModelHealth(timeoutMs = 3000): Promise<HealthModel | null> {
    if (this.blocked) return null
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`${this.baseURL}/health`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: controller.signal
      })
      if (!response.ok) return null
      const body = (await response.json()) as HealthResponse
      const models = body.all_models_loaded ?? []
      // Prefer the entry matching our configured chat model; otherwise fall back
      // to whatever LLM the server currently has loaded. Omni collections have
      // no backend of their own , chat runs on a loaded LLM component , so the
      // collection name never matches an LLM here; the loaded-LLM fallbacks
      // resolve context from that component instead of dropping to the default.
      return (
        models.find((m) => m.type === 'llm' && m.model_name === this.model) ??
        models.find((m) => m.type === 'llm' && m.model_name === body.model_loaded) ??
        models.find((m) => m.type === 'llm' && m.loaded) ??
        models.find((m) => m.type === 'llm') ??
        null
      )
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Resolve the effective context window (in tokens) for the chat model:
   *   1. an explicit override (config/env) always wins;
   *   2. otherwise the loaded model's runtime `ctx_size` from /health;
   *   3. otherwise a conservative built-in fallback.
   * A successful server lookup is cached until the context is changed.
   * Other servers are asked their own way, and the override doesn't apply.
   */
  async resolveContextSize(): Promise<{ size: number; source: ContextInfo['source'] }> {
    await this.ensureServer()
    if (this.adapter) {
      const { size, source } = await this.readServerContext()
      return { size, source }
    }
    if (this.contextOverride) return { size: this.contextOverride, source: 'override' }
    if (this.cachedServerContext) return { size: this.cachedServerContext, source: 'server' }

    const entry = await this.fetchModelHealth()
    if (entry?.max_context_window && entry.max_context_window > 0) {
      this.cachedMaxContext = entry.max_context_window
    }
    const ctx = entry?.recipe_options?.ctx_size
    if (typeof ctx === 'number' && ctx > 0) {
      this.cachedServerContext = ctx
      return { size: ctx, source: 'server' }
    }
    return { size: DEFAULT_CONTEXT_SIZE, source: 'default' }
  }

  /**
   * The window of a server other than Lemonade: what it reports, else the size
   * the user gave (OpenAI-compatible servers), else an assumed one. `load` lets
   * the model be loaded to find out.
   */
  private async readServerContext(load = false): Promise<ServerContext> {
    const cached = this.serverContext
    if (
      cached &&
      cached.model === this.model &&
      Date.now() - cached.at < SERVER_CONTEXT_TTL_MS &&
      (cached.reported || !load)
    ) {
      return cached
    }
    const adapter = this.blocked ? null : this.adapter
    let window: ContextWindow = {}
    if (adapter) {
      // The server may be serving something else since the last look.
      this.modelChecked = false
      await this.checkModel()
      if (this.model) window = await adapter.contextWindow(this.model, load)
    }
    const known = cached?.model === this.model ? cached : undefined
    const size = window.size ?? (known?.reported ? known.size : undefined)
    const manual = this.kind === 'openai' ? this.manualContext : undefined
    this.serverContext = {
      model: this.model,
      size: size ?? manual ?? (this.kind === 'ollama' ? DEFAULT_CONTEXT_SIZE : DEFAULT_OPENAI_CONTEXT),
      source: size ? 'server' : manual ? 'override' : 'default',
      max: window.max ?? known?.max,
      reported: Boolean(size),
      at: Date.now()
    }
    return this.serverContext
  }

  /** Settle on a chat model the server actually has. */
  private async checkModel(): Promise<void> {
    if (!this.adapter || this.blocked || this.modelChecked) return
    const models = await this.adapter.listModels()
    if (models) this.chooseModel(models)
  }

  /** The saved model if the server has it, else one it does have. */
  private chooseModel(models: ServerModel[]): void {
    for (const m of models) {
      if (m.vision !== undefined) this.visionCapable.set(m.id, m.vision)
    }
    this.modelChecked = true
    if (models.some((m) => m.id === this.model)) return
    const pick = models.find((m) => m.chat && m.tools) ?? models.find((m) => m.chat)
    if (pick) this.model = pick.id
  }

  /**
   * List the models the server knows about, merged with which one is currently
   * loaded (from /health). A model is flagged `agentReady` when its labels
   * advertise tool-calling , the capability the agent loop depends on.
   */
  async listModels(): Promise<ModelInfo[]> {
    await this.ensureServer()
    if (this.blocked) return []
    if (this.adapter) {
      const models = await this.adapter.listModels()
      if (!models) return []
      this.chooseModel(models)
      return models.map((m) => toModelInfo(m, this.model))
    }

    // 1. The plain /models list reports only *downloaded* models. We use it as
    //    the authoritative "is this on disk?" signal, since the full catalogue
    //    (below) can under-report downloaded state for pointer-based Omni
    //    collections whose components are already present.
    const downloadedEntries =
      (await this.getJson<{ data?: ModelsEntry[] }>('/models', 5000))?.data ?? []
    const downloadedIds = new Set<string>()
    for (const e of downloadedEntries) if (e.id) downloadedIds.add(e.id)

    // 2. The full catalogue (show_all=true) is the source of truth for *which*
    //    models to display, so not-yet-downloaded models , and models the user
    //    just uninstalled , stay visible with a Download button instead of
    //    vanishing from the list.
    let entries =
      (await this.getJson<{ data?: ModelsEntry[] }>('/models?show_all=true', 5000))?.data ?? []
    // If the full catalogue couldn't be fetched, fall back to whatever the
    // downloaded-only list returned so the picker still works offline-ish.
    if (entries.length === 0) entries = downloadedEntries

    // Which model ids are currently loaded, per /health.
    const loaded = new Set<string>()
    const health = await this.getJson<HealthResponse>('/health', 3000)
    for (const m of health?.all_models_loaded ?? []) {
      if (m.loaded && m.model_name) loaded.add(m.model_name)
    }

    // A model is on disk when the downloaded-only list says so, or the catalogue
    // entry itself does.
    const onDisk = new Set(downloadedIds)
    for (const e of entries) if (e.id && e.downloaded) onDisk.add(e.id)

    return entries.map((e) => {
      const labels = e.labels ?? []
      // Omni is a router recipe that loads several models at once; the server
      // tags these entries with recipe 'collection.omni'. They're multimodal
      // and well-suited to agentic use.
      const omni = e.recipe === 'collection.omni'
      const components = omni ? (e.components ?? []) : undefined
      // Vision-capable models advertise the 'vision' label (they ship an mmproj
      // projector); Omni routers bundle a vision component. Cache this so chat()
      // can avoid sending images to a model that can't accept them.
      if (e.id) this.visionCapable.set(e.id, omni || labels.includes('vision'))
      // A collection has no weights of its own, so it counts as downloaded once
      // its manifest is pulled and every component is on disk. The server's own
      // flag for it can't be trusted: v2026.46 flips it to false as soon as the
      // collection is loaded, which left a fully installed Omni model showing a
      // "Download" button instead of "Load".
      const collectionOnDisk =
        components !== undefined &&
        components.length > 0 &&
        components.every((c) => onDisk.has(c))
      return {
        id: e.id ?? '',
        type: modelTypeFromLabels(labels, omni),
        labels,
        maxContextWindow: e.max_context_window,
        sizeGb: e.size,
        // Trust the authoritative downloaded-only list first; the full catalogue
        // can report a pointer Omni collection as not-downloaded even when its
        // components are already on disk.
        downloaded: omni ? collectionOnDisk : e.id ? onDisk.has(e.id) : false,
        loaded: e.id ? loaded.has(e.id) : false,
        agentReady: labels.includes('tool-calling') || omni,
        omni,
        components,
        systemPrompt: omni ? e.system_prompt : undefined,
        active: e.id === this.model
      }
    })
  }

  /**
   * Load a model on the server via /load and make it the app's active chat
   * model. Loads with `ctxSize` (default 8192) so the model is immediately
   * usable for tool-heavy agent turns without a manual context bump. Clears
   * cached context so the next budget check reflects the new model. Loading
   * (and any download) can take a while, so the timeout is long.
   */
  async loadModel(
    id: string,
    ctxSize?: number
  ): Promise<{ ok: boolean; error?: string }> {
    await this.ensureServer()
    if (this.blocked) return { ok: false, error: this.blocked }
    if (this.adapter) return this.switchModel(id)
    this.activeLoad?.abort()
    const operation = new AbortController()
    this.activeLoad = operation
    const requestedContext = ctxSize ?? this.preferredContextSize ?? DEFAULT_LOAD_CONTEXT
    const superseded = (): boolean => this.activeLoad !== operation || operation.signal.aborted
    const supersededResult = (): { ok: false; error: string } => ({
      ok: false,
      error: 'Model load was superseded by a newer request.'
    })

    // Pointer-based Omni collections (e.g. LMX-Omni-*, RPG-HaloTales) resolve
    // their component list only after their manifest is downloaded, and the
    // server's /load intentionally skips downloading for collection recipes.
    // Loading such a collection before it's pulled fails with "GGUF file not
    // found for checkpoint", so pull it first to register + fetch its parts. The
    // same goes for a collection whose manifest is known but whose components
    // aren't all on disk (e.g. after the server's model store was replaced).
    try {
      const status = await this.fetchCollectionStatus(id, operation.signal)
      if (superseded()) return supersededResult()
      if (status?.isCollection && !isCollectionReady(status)) {
        console.info(
          `[lemonade] Omni model "${id}" isn't fully downloaded ` +
            (status.components.length === 0
              ? '(no component list yet)'
              : `(missing ${status.missing.join(', ')})`) +
            '; pulling it before loading, which can take several minutes'
        )
        const pulled = await this.pullModel(id, operation.signal)
        if (superseded()) return supersededResult()
        if (!pulled.ok) return pulled
      }

      const response = await fetch(`${this.baseURL}/load`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ model_name: id, ctx_size: requestedContext }),
        signal: AbortSignal.any([operation.signal, AbortSignal.timeout(300_000)])
      })
      if (superseded()) return supersededResult()
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const error = `Server returned ${response.status}: ${detail || 'load failed'}`
        console.warn(`[lemonade] loading "${id}" failed: ${error}`)
        return { ok: false, error }
      }
      this.model = id
      this.contextOverride = undefined
      this.preferredContextSize = requestedContext
      this.cachedServerContext = requestedContext
      this.cachedMaxContext = undefined
      console.info(`[lemonade] loaded "${id}"`)
      // The server ignores `ctx_size` when loading a collection (each component
      // loads with its own saved options), so apply it to the chat component
      // ourselves. Without this an Omni model comes up with a 4096-token window
      // that the agent's tool-heavy prompt can't fit.
      if (status?.isCollection) await this.matchCollectionContext(requestedContext, operation.signal)
      if (superseded()) return supersededResult()
      return { ok: true }
    } catch (err) {
      if (superseded()) return supersededResult()
      const error = err instanceof Error ? err.message : String(err)
      console.warn(`[lemonade] loading "${id}" failed: ${error}`)
      return { ok: false, error }
    } finally {
      if (this.activeLoad === operation) this.activeLoad = null
    }
  }

  /** Make `id` the chat model on a server other than Lemonade, loading it first
   * where the server can. */
  private async switchModel(id: string): Promise<{ ok: boolean; error?: string }> {
    this.activeLoad?.abort()
    const operation = new AbortController()
    this.activeLoad = operation
    try {
      await this.adapter?.loadModel?.(id, operation.signal)
      if (operation.signal.aborted) {
        return { ok: false, error: 'Model load was superseded by a newer request.' }
      }
      this.model = id
      this.modelChecked = true
      this.serverContext = undefined
      console.info(`[server] using "${id}"`)
      return { ok: true }
    } catch (err) {
      const error = operation.signal.aborted
        ? 'Model load was superseded by a newer request.'
        : err instanceof Error ? err.message : String(err)
      console.warn(`[server] loading "${id}" failed: ${error}`)
      return { ok: false, error }
    } finally {
      if (this.activeLoad === operation) this.activeLoad = null
    }
  }

  /**
   * Make an Omni collection's chat component run with at least `ctxSize` tokens
   * of context. A collection's `/load` doesn't forward `ctx_size` to its parts,
   * so after loading one the LLM component is reloaded directly with the size
   * persisted (`save_options`), mirroring what the context editor does. Best
   * effort: failures are logged and leave the component as it was.
   */
  private async matchCollectionContext(ctxSize: number, signal?: AbortSignal): Promise<void> {
    try {
      const llm = await this.fetchModelHealth()
      const component = llm?.model_name
      const current = llm?.recipe_options?.ctx_size
      if (!component || typeof current !== 'number') return
      if (current >= ctxSize) {
        this.cachedServerContext = current
        return
      }
      console.info(
        `[lemonade] "${component}" (chat component of "${this.model}") runs with a ${current}-token ` +
          `context; reloading it with ${ctxSize}`
      )
      const response = await fetch(`${this.baseURL}/load`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ model_name: component, ctx_size: ctxSize, save_options: true }),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(180_000)])
          : AbortSignal.timeout(180_000)
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        console.warn(
          `[lemonade] couldn't raise "${component}" to ${ctxSize} tokens: ` +
            `server returned ${response.status}: ${detail || 'load failed'}`
        )
        return
      }
      this.cachedServerContext = ctxSize
    } catch (err) {
      if (signal?.aborted) return
      console.warn(
        `[lemonade] couldn't raise the chat component's context: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  /**
   * Download a model (and, for Omni collections, its manifest and component
   * models) via the server's /pull. Used to prime a not-yet-downloaded Omni
   * collection before /load, since collection routers only resolve their
   * component list once their manifest is present. Downloads can be large, so
   * the timeout is generous.
   */
  async pullModel(id: string, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> {
    // Whatever was known about this collection is stale once a pull starts.
    this.collectionReadyAt.delete(id)
    try {
      const response = await fetch(`${this.baseURL}/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ model_name: id, stream: false }),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(1_800_000)])
          : AbortSignal.timeout(1_800_000)
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const error = `Server returned ${response.status}: ${detail || 'pull failed'}`
        console.warn(`[lemonade] pulling "${id}" failed: ${error}`)
        return { ok: false, error }
      }
      console.info(`[lemonade] pulled "${id}"`)
      return { ok: true }
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, error: 'Model load was superseded by a newer request.' }
      }
      const error = err instanceof Error ? err.message : String(err)
      console.warn(`[lemonade] pulling "${id}" failed: ${error}`)
      return { ok: false, error }
    }
  }

  /**
   * Delete a downloaded model through the server that offered it. Lemonade
   * deletes only the Omni collection entry, not its component models.
   */
  async deleteModel(id: string, server: ServerKind): Promise<{ ok: boolean; error?: string }> {
    const generation = this.generation
    await this.ensureServer()
    if (this.blocked) return { ok: false, error: this.blocked }
    if (generation !== this.generation || server !== this.kind) {
      return { ok: false, error: 'The model server changed. Reopen Models and try again.' }
    }
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, error: 'A model name is required.' }
    }
    const adapter = this.adapter
    if (adapter) {
      if (!adapter.deleteModel) {
        return { ok: false, error: 'Delete models with the server’s own tools.' }
      }
      try {
        await adapter.deleteModel(id)
        if (adapter === this.adapter) {
          this.visionCapable.delete(id)
          this.noThinkingSwitch.delete(id)
          if (this.model === id) {
            this.model = ''
            this.modelChecked = false
            this.serverContext = undefined
          }
        }
        console.info(`[server] deleted "${id}" from ${SERVER_NAMES[server]}`)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60000)
    // What's known about this model (a collection's readiness, a speech model
    // picked earlier) is out of date the moment it is deleted.
    this.collectionReadyAt.delete(id)
    this.resolvedAudioModels.clear()
    try {
      const response = await fetch(`${this.baseURL}/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ model_name: id }),
        signal: controller.signal
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        return {
          ok: false,
          error: `Server returned ${response.status}: ${detail || 'delete failed'}`
        }
      }
      console.info(`[lemonade] deleted "${id}"`)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Unload a model from server memory via the server's /unload, freeing its RAM
   * while leaving the server running. The model stays on disk and the server
   * will reload it on demand. Leaves `this.model` untouched: the app's active
   * chat model is a configuration choice independent of what's resident in
   * memory, so an unloaded active model simply reloads on the next request.
   */
  async unloadModel(id: string): Promise<{ ok: boolean; error?: string }> {
    await this.ensureServer()
    if (this.blocked) return { ok: false, error: this.blocked }
    if (this.adapter) {
      if (!this.adapter.unloadModel) {
        return { ok: false, error: 'This server doesn’t unload models on request.' }
      }
      try {
        await this.adapter.unloadModel(id)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60000)
    try {
      const response = await fetch(`${this.baseURL}/unload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ model_name: id }),
        signal: controller.signal
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        return {
          ok: false,
          error: `Server returned ${response.status}: ${detail || 'unload failed'}`
        }
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Normalize a raw /downloads job snapshot into the renderer's DownloadJob. */
  private mapDownload(e: DownloadEntry): DownloadJob {
    const status = (e.status ?? 'downloading') as DownloadJob['status']
    return {
      id: e.id ?? (e.model_name ? `model:${e.model_name}` : ''),
      modelName: e.model_name ?? '',
      status: ['downloading', 'paused', 'cancelled', 'completed', 'error'].includes(status)
        ? status
        : 'downloading',
      running: e.running ?? false,
      percent: typeof e.percent === 'number' ? e.percent : 0,
      // Prefer the whole-job cumulative total; fall back to the per-file count.
      bytesDownloaded:
        e.cumulative_bytes_downloaded ??
        e.overall_bytes_downloaded ??
        e.bytes_downloaded ??
        0,
      bytesTotal: e.total_download_size || e.bytes_total || 0,
      fileIndex: e.file_index,
      totalFiles: e.total_files,
      complete: e.complete ?? false,
      error: e.error
    }
  }

  /**
   * Start a model download and return its initial snapshot. Lemonade owns
   * its background jobs; the Ollama adapter owns its pull streams. Poll
   * {@link listDownloads} to track progress.
   */
  async startDownload(id: string): Promise<DownloadJob> {
    await this.ensureServer()
    this.assertAllowed()
    if (this.adapter?.downloads) return this.adapter.downloads.start(id)
    if (this.adapter) throw new Error('Download models with the server’s own tools.')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30000)
    this.collectionReadyAt.delete(id)
    try {
      const response = await fetch(`${this.baseURL}/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ model_name: id, stream: true, subscribe: false }),
        signal: controller.signal
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`Server returned ${response.status}: ${detail || 'download failed'}`)
      }
      const body = (await response.json()) as DownloadEntry
      console.info(`[lemonade] started downloading "${id}"`)
      return this.mapDownload({ ...body, model_name: body.model_name ?? id })
    } finally {
      clearTimeout(timer)
    }
  }

  /** List the current model download jobs (for live progress). */
  async listDownloads(): Promise<DownloadJob[]> {
    await this.ensureServer()
    if (this.blocked) return []
    if (this.adapter) return this.adapter.downloads?.list() ?? []
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await fetch(`${this.baseURL}/downloads`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: controller.signal
      })
      if (!response.ok) return []
      const body = (await response.json()) as DownloadEntry[]
      return (body ?? []).filter((e) => e.model_name).map((e) => this.mapDownload(e))
    } catch {
      return []
    } finally {
      clearTimeout(timer)
    }
  }

  /** Pause (Lemonade only), cancel, or remove a model download job. */
  async controlDownload(id: string, action: 'pause' | 'cancel' | 'remove'): Promise<void> {
    if (id.startsWith('ollama:')) {
      if (!this.blocked) this.adapter?.downloads?.control(id, action)
      return
    }
    if (this.adapter || this.blocked) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10000)
    try {
      await fetch(`${this.baseURL}/downloads/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ id, action }),
        signal: controller.signal
      })
    } catch {
      // Best-effort; the next poll reflects the real job state regardless.
    } finally {
      clearTimeout(timer)
    }
  }

  /** GET `path` (relative to the base URL) as JSON, or null on any failure
   * (unreachable, timed out, non-2xx, or not JSON). */
  async getJson<T>(
    path: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<T | null> {
    // These are Lemonade's own routes.
    if (this.blocked || this.adapter) return null
    try {
      const response = await fetch(`${this.baseURL}${path}`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs)
      })
      if (!response.ok) return null
      return (await response.json()) as T
    } catch {
      return null
    }
  }

  /** Fetch a single model's registry entry from /models/{id}, or null. */
  private async fetchModelEntry(id: string, signal?: AbortSignal): Promise<ModelsEntry | null> {
    return this.getJson<ModelsEntry>(`/models/${encodeURIComponent(id)}`, 5000, signal)
  }

  /**
   * Whether `id` is an Omni collection and, if so, which of its components are
   * missing. Null when the server can't be asked (down, or it doesn't know the
   * id); callers then proceed and let the real request report the problem. The
   * answer also records whether the model is a collection at all, so chat() can
   * skip this lookup for ordinary models.
   */
  private async fetchCollectionStatus(
    id: string,
    signal?: AbortSignal
  ): Promise<CollectionStatus | null> {
    const entry = await this.fetchModelEntry(id, signal)
    if (!entry) return null
    let status = collectionStatus(entry)
    // Older and transitional servers may omit all or only some component
    // states. Fill every unrepresented component from the downloaded-only list.
    const represented = new Set((entry.models ?? []).flatMap((model) => (model.id ? [model.id] : [])))
    if (
      status.isCollection &&
      status.components.length > 0 &&
      status.components.some((component) => !represented.has(component))
    ) {
      const body = await this.getJson<{ data?: ModelsEntry[] }>('/models', 5000, signal)
      if (body) {
        const downloaded = new Set<string>()
        for (const e of body.data ?? []) if (e.id) downloaded.add(e.id)
        status = collectionStatus(entry, downloaded)
      }
    }
    if (signal?.aborted) return null
    this.collectionKinds.set(id, status.isCollection)
    return status
  }

  /**
   * On startup, make sure the active chat model is loaded with at least the
   * default context window. The server (and its own defaults) may have the
   * model unloaded or loaded at a smaller context after a restart, which is why
   * the app's context budget would otherwise revert to the 4096 fallback. This
   * runs best-effort: any failure (server down, model still downloading) is
   * logged and swallowed so it never blocks app launch.
   */
  async ensureModelLoaded(ctxSize: number = DEFAULT_LOAD_CONTEXT): Promise<void> {
    this.preferredContextSize = ctxSize
    try {
      await this.ensureServer()
      // Other servers load on the first request, with their own settings.
      if (this.adapter || this.blocked) return
      const entry = await this.fetchModelHealth()
      const current = entry?.recipe_options?.ctx_size
      // Already loaded at a big-enough context -> leave it (don't downgrade a
      // context the user may have raised on purpose).
      if (entry?.loaded && typeof current === 'number' && current >= ctxSize) return
      const result = await this.loadModel(this.model, ctxSize)
      if (!result.ok) {
        console.warn(`[lemonade] couldn't load "${this.model}" at startup: ${result.error}`)
      }
    } catch (err) {
      console.warn('[lemonade] startup model load failed:', err)
    }
  }

  /** Context-window info for the renderer to display. */
  async getContextInfo(): Promise<ContextInfo> {
    const { size, source } = await this.resolveContextSize()
    // The model's advertised max is a display hint. When it's still unknown
    // (e.g. /health didn't report it, or the active model is an Omni collection
    // that has no context of its own) resolve it from the loaded LLM component
    // and cache it for subsequent reads.
    if (!this.adapter && this.cachedMaxContext === undefined) {
      this.cachedMaxContext = await this.resolveMaxContextWindow()
    }
    return {
      model: this.model,
      contextSize: size,
      maxContextWindow: this.adapter ? this.serverContext?.max : this.cachedMaxContext,
      reserve: this.reserveFor(size),
      maxCompletionTokens: this.maxCompletionTokens,
      source
    }
  }

  /**
   * Best-effort resolution of the *display* max context window (a UI hint).
   *
   * For a plain model this is its own catalogue `max_context_window`. For an
   * Omni collection , a router with no context window of its own , chat runs on
   * a loaded LLM component (e.g. Qwen3-…-GGUF), so we resolve the max from that
   * component instead of the collection entry, which reports none. The loaded
   * LLM's name comes from /health (fetchModelHealth already prefers it over the
   * collection name); we then read its catalogue entry for the max.
   */
  private async resolveMaxContextWindow(): Promise<number | undefined> {
    const health = await this.fetchModelHealth()
    // /health sometimes carries it directly (for a plain model or a component).
    if (health?.max_context_window && health.max_context_window > 0) {
      return health.max_context_window
    }
    // Otherwise consult the /models catalogue. Prefer the loaded LLM component's
    // name (set for Omni collections); fall back to the configured model id.
    const llmName = health?.model_name ?? this.model
    const viaComponent = await this.fetchModelEntry(llmName)
    if (viaComponent?.max_context_window && viaComponent.max_context_window > 0) {
      return viaComponent.max_context_window
    }
    // Last resort: the configured model's own entry, when it differs from the
    // component we just tried (a plain model whose health named something else).
    if (llmName !== this.model) {
      const own = await this.fetchModelEntry(this.model)
      if (own?.max_context_window && own.max_context_window > 0) {
        return own.max_context_window
      }
    }
    return undefined
  }

  /**
   * Reload the chat model with a new runtime context size via lemond's /load
   * endpoint. On success the cached budget is updated so the next request is
   * checked against the new window. Reloading can take a while, so the timeout
   * is generous.
   */
  async setContextSize(ctxSize: number): Promise<ContextInfo & { error?: string }> {
    await this.ensureServer()
    if (this.adapter || this.blocked) {
      const info = await this.getContextInfo()
      if (this.blocked) return { ...info, error: this.blocked }
      if (!(await this.serverInfo()).contextEditable) {
        return { ...info, error: 'The context size is set on the server.' }
      }
      this.setManualContextSize(ctxSize)
      return this.getContextInfo()
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 180000)
    try {
      // Omni collections have no backend of their own: chat runs through the
      // server's collection orchestrator, which (re)loads each component from
      // its *saved* recipe_options.json , a transient ctx_size sent to the
      // collection is never forwarded to its parts. So target the loaded LLM
      // component directly and persist the size (save_options) so the next
      // collection turn doesn't reload the component back to its old default.
      const isCollection =
        (await this.fetchModelEntry(this.model))?.recipe === 'collection.omni'
      let target = this.model
      let saveOptions = false
      if (isCollection) {
        const component = (await this.fetchModelHealth())?.model_name
        if (component) {
          target = component
          saveOptions = true
        }
      }
      const response = await fetch(`${this.baseURL}/load`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify({ model_name: target, ctx_size: ctxSize, save_options: saveOptions }),
        signal: controller.signal
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const info = await this.getContextInfo()
        return { ...info, error: `Server returned ${response.status}: ${detail || 'load failed'}` }
      }
      // Trust the requested size and refresh the max/window cache from health.
      this.cachedServerContext = ctxSize
      const entry = await this.fetchModelHealth()
      if (entry?.max_context_window && entry.max_context_window > 0) {
        this.cachedMaxContext = entry.max_context_window
      }
      if (typeof entry?.recipe_options?.ctx_size === 'number') {
        this.cachedServerContext = entry.recipe_options.ctx_size
      }
      // /health may not report the model's advertised max; resolve it (via the
      // loaded LLM component for Omni collections) so the UI hint has a value.
      if (this.cachedMaxContext === undefined) {
        this.cachedMaxContext = await this.resolveMaxContextWindow()
      }
      // The user explicitly changed context from the UI. Honor that live choice
      // for the current session even when an env/config override was present,
      // so budget checks and warnings reflect what the server is now running.
      this.contextOverride = undefined
      this.preferredContextSize = this.cachedServerContext
      return {
        model: this.model,
        contextSize: this.cachedServerContext,
        maxContextWindow: this.cachedMaxContext,
        reserve: this.reserveFor(this.cachedServerContext),
        maxCompletionTokens: this.maxCompletionTokens,
        source: 'server'
      }
    } catch (err) {
      const info = await this.getContextInfo()
      return { ...info, error: err instanceof Error ? err.message : String(err) }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Rough token estimate for an outgoing request. Serializes the messages and
   * tool schemas and applies the common ~4-chars-per-token heuristic. This is
   * intentionally approximate: it only needs to be good enough to warn before a
   * request would exceed the model's context window.
   */
  estimateTokens(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[]
  ): number {
    const payload = JSON.stringify(messages) + JSON.stringify(tools ?? [])
    // Tokenizers spend about a token on every digit. Other servers refuse a prompt
    // that is too long, but Ollama drops messages, so numbers are counted in full.
    const digits =
      this.kind === 'ollama'
        ? (payload.replace(/data:[\w/+.-]+;base64,[^"]*/g, '').match(/\d/g)?.length ?? 0)
        : 0
    return Math.ceil((payload.length + digits * 3) / 4)
  }

  /**
   * Compare an outgoing request against the resolved context budget so the
   * agent can warn (or block) before the server rejects an over-long prompt.
   */
  async checkBudget(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[]
  ): Promise<ContextBudget> {
    await this.ensureServer()
    // A request is about to be sent, so the model may be loaded to learn its window.
    if (this.adapter) await this.readServerContext(true)
    const { size, source } = await this.resolveContextSize()
    const estimatedTokens = this.estimateTokens(messages, tools)
    const reserve = this.reserveFor(size)
    const usable = this.kind === 'ollama' ? Math.floor(size * OLLAMA_WINDOW_SHARE) : size
    const budget = Math.max(0, usable - reserve)
    const overflow = estimatedTokens > budget
    const warn = !overflow && estimatedTokens > budget * 0.85
    return {
      estimatedTokens,
      contextSize: size,
      reserve,
      budget,
      overflow,
      warn,
      source
    }
  }

  /**
   * Break the estimated prompt size down by category so the UI can show where
   * the context window is going. Uses the same ~4-chars-per-token heuristic as
   * `estimateTokens`, applied to each subset. `systemPrompt` is folded into the
   * system-instructions bucket when the history doesn't already carry a system
   * message (mirroring what the agent loop injects before sending).
   */
  async contextBreakdown(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    systemPrompt: string
  ): Promise<ContextBreakdown> {
    const { size } = await this.resolveContextSize()
    const est = (s: string): number => Math.ceil(s.length / 4)
    const contentOf = (m: ChatCompletionMessageParam): string =>
      typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')

    // The loop puts the app's own prompt first each turn. A conversation held by the
    // renderer does not carry it (only a summary or a plan pin may be there), so
    // count the prompt unless a copy is already among the messages.
    const hasBase = messages.some((m) => isBasePromptMessage(m, systemPrompt))
    const systemText =
      messages
        .filter((m) => m.role === 'system')
        .map(contentOf)
        .join('') + (hasBase || !systemPrompt ? '' : systemPrompt)

    const messagesText = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map(contentOf)
      .join('')
    const toolResultsText = messages
      .filter((m) => m.role === 'tool')
      .map(contentOf)
      .join('')
    const toolDefsText = JSON.stringify(tools ?? [])

    const systemInstructions = est(systemText)
    const toolDefinitions = est(toolDefsText)
    const messagesTokens = est(messagesText)
    const toolResults = est(toolResultsText)

    // Total is estimated the same way the budget check does, so the indicator
    // agrees with the warn/overflow logic. `other` captures JSON structural
    // overhead (roles, ids, keys) not attributed to a content bucket above.
    const effective =
      hasBase || !systemPrompt
        ? messages
        : [{ role: 'system', content: systemPrompt } as ChatCompletionMessageParam, ...messages]
    const usedTokens = this.estimateTokens(effective, tools)
    const categorized = systemInstructions + toolDefinitions + messagesTokens + toolResults
    const other = Math.max(0, usedTokens - categorized)

    return {
      model: this.model,
      contextSize: size,
      reserve: this.reserveFor(size),
      usedTokens,
      categories: {
        systemInstructions,
        toolDefinitions,
        messages: messagesTokens,
        toolResults,
        other
      }
    }
  }

  /**
   * Whether `id` is the id of a model that accepts image input, using the cache
   * populated by listModels(). On a cache miss it refreshes the model list once
   * (which fills the cache) before answering. Defaults to false when the answer
   * can't be determined, so images are stripped rather than risking a 500.
   */
  private async modelSupportsVision(id: string): Promise<boolean> {
    if (!id) return false
    const cached = this.visionCapable.get(id)
    if (cached !== undefined) return cached
    try {
      await this.listModels()
    } catch {
      // Best-effort; fall through to the default below.
    }
    return this.visionCapable.get(id) ?? false
  }

  /** Whether the server currently has a download running for `id`. */
  private async isDownloading(id: string): Promise<boolean> {
    const jobs = await this.listDownloads()
    return jobs.some((j) => j.modelName === id && (j.running || j.status === 'downloading'))
  }

  /**
   * Refuse to chat with an Omni collection that can't answer yet, with a clear
   * reason, instead of sending the request and showing the server's reply.
   *
   * A collection only lists its components once its manifest is pulled, and each
   * component has to be on disk. Chat sent before that makes the server pull the
   * parts *inside the request* (minutes of silence) and then fail with the cryptic
   * "Collection '…' has no chat-capable component", delivered as if it were the
   * model's answer. Ordinary models are recognised on the first call and skipped
   * from then on; a confirmed-ready collection is trusted for a short while.
   */
  private async assertChatModelReady(): Promise<void> {
    const id = this.model
    if (this.collectionKinds.get(id) === false) return
    const readyAt = this.collectionReadyAt.get(id)
    if (readyAt !== undefined && Date.now() - readyAt < COLLECTION_READY_TTL_MS) return
    const status = await this.fetchCollectionStatus(id)
    // Couldn't ask (server down, unknown id) or not a collection: let the real
    // request run and report whatever is actually wrong.
    if (!status?.isCollection) return
    if (isCollectionReady(status)) {
      this.collectionReadyAt.set(id, Date.now())
      return
    }
    this.collectionReadyAt.delete(id)
    const message = describeCollectionNotReady(id, status, await this.isDownloading(id))
    console.warn(`[lemonade] ${message}`)
    throw new Error(message)
  }

  /**
   * Turn an Omni collection's in-band failure (see parseCollectionError) into a
   * real, explained error. Also recalibrates the context window when the failure
   * reveals the server runs a smaller one than the app assumed.
   */
  private collectionFailure(reason: string): Error {
    const id = this.model
    this.collectionReadyAt.delete(id)
    if (/no chat-capable component/i.test(reason)) {
      return new Error(
        `The Omni model "${id}" can't chat yet: its component models aren't downloaded on the ` +
          'Lemonade server. Open Models and download it (or pick another model), then try again.'
      )
    }
    const overflow = parseContextOverflow(reason)
    if (overflow) {
      // Believe the server: budget against the window it really runs from now
      // on, so the agent warns/compacts before sending instead of failing here.
      this.cachedServerContext = overflow.available
      this.contextOverride = undefined
      return new Error(
        `This request needs about ${overflow.requested.toLocaleString()} tokens but "${id}" is ` +
          `running with only a ${overflow.available.toLocaleString()}-token context on the ` +
          'server. Raise it from the context button in the status bar, or start a new session.'
      )
    }
    return new Error(`The Omni model "${id}" reported an error: ${reason}`)
  }

  /**
   * One chat completion (see `complete`). A server other than Lemonade may
   * refuse images, or the request to turn thinking off, so a refused request is
   * tried once without one of them.
   */
  async chat(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    signal?: AbortSignal,
    onReasoning?: (delta: string) => void,
    options: ChatOptions = {}
  ): Promise<OpenAI.Chat.Completions.ChatCompletion.Choice> {
    await this.ensureServer()
    this.assertAllowed()
    if (this.adapter) await this.checkModel()
    else await this.assertChatModelReady()
    if (this.adapter && this.modelChecked && !this.model) {
      throw new Error('The server has no chat model. Add one with its own tools, then try again.')
    }
    try {
      return await this.complete(messages, tools, signal, onReasoning, options)
    } catch (err) {
      const without = this.adapter && !signal?.aborted ? this.retryWithout(err, messages, options) : null
      if (!without) throw err
      const model = this.model
      let choice: OpenAI.Chat.Completions.ChatCompletion.Choice
      try {
        choice = await this.complete(messages, tools, signal, onReasoning, options, without)
      } catch (again) {
        throw signal?.aborted ? again : err
      }
      // Only now is it known what the server objected to.
      if (without.images) this.visionCapable.set(model, false)
      if (without.thinkingSwitch) this.noThinkingSwitch.add(model)
      console.warn(
        `[server] "${model}" refused ${without.images ? 'images' : 'turning thinking off'}; leaving it out`
      )
      return choice
    }
  }

  private retryWithout(
    err: unknown,
    messages: ChatCompletionMessageParam[],
    options: ChatOptions
  ): Without | null {
    if (!(err instanceof OpenAI.APIError) || ![400, 422, 500].includes(err.status ?? 0)) return null
    if (parseContextOverflow(err.message)) return null
    if (messagesHaveImages(messages) && this.visionCapable.get(this.model) === undefined) {
      return { images: true }
    }
    const thinking = options.enableThinking ?? this.enableThinking
    return !thinking && !this.noThinkingSwitch.has(this.model) ? { thinkingSwitch: true } : null
  }

  /**
   * Single chat completion. Tools are passed straight through in OpenAI
   * function-tool shape; the model may respond with tool_calls that the agent
   * loop is responsible for executing.
   *
   * The request is *streamed* even though callers only consume the final,
   * reassembled result. This is deliberate and load-bearing for the stop
   * button: with a non-streamed request, aborting the fetch closes the socket,
   * but the OpenAI-compatible backend (llama.cpp / OGA) doesn't notice the
   * client is gone until it writes the response , which never happens until the
   * whole reply is generated , so it keeps the GPU/NPU busy to completion (the
   * fan keeps spinning). Streaming makes the backend write a chunk per token,
   * so the dropped connection is detected on the next token and generation
   * stops promptly when the user hits stop.
   *
   * `options` override the reply cap and the thinking switch for this call only.
   * A reply that starts repeating itself, or a request that goes silent for too
   * long, is aborted and reported as a `RepetitionError` or a `StallError`.
   */
  private async complete(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    signal?: AbortSignal,
    onReasoning?: (delta: string) => void,
    options: ChatOptions = {},
    without: Without = {}
  ): Promise<OpenAI.Chat.Completions.ChatCompletion.Choice> {
    const replyCap = options.maxTokens ?? this.maxCompletionTokens
    const thinking =
      (options.enableThinking ?? this.enableThinking) ||
      Boolean(without.thinkingSwitch) ||
      this.noThinkingSwitch.has(this.model)
    // Text-only models reject inline images with a 500 that aborts the turn. If
    // any message carries an image and the loaded model can't see images, strip
    // the image parts and leave a note so the request stays valid and the model
    // can explain the limitation instead of the request failing outright. Other
    // servers may not say what a model can see, so images go unless one said no.
    const normalized = mergeSystemMessages(messages)
    const outgoing = messagesHaveImages(normalized)
      ? (this.adapter
          ? !without.images && this.visionCapable.get(this.model) !== false
          : await this.modelSupportsVision(this.model))
        ? normalized
        : normalized.map(stripImageContent)
      : normalized
    // Cap the reply so a ruminating reasoning model can't generate until it
    // exhausts the context window ("overthinks it and takes forever"). 0 leaves
    // it uncapped (server default). The thinking switch is sent only when off, so
    // the model's own default stays untouched when on.
    const serverParams = this.adapter
      ? this.adapter.chatParams(replyCap, thinking)
      : {
          max_completion_tokens: replyCap > 0 ? replyCap : undefined,
          // llama.cpp-backed models (e.g. Qwen3) skip their thinking phase when
          // the chat template is told so. Omni collections are run by the
          // server's own loop, so they're left alone.
          ...(!thinking && !this.collectionKinds.get(this.model)
            ? { chat_template_kwargs: { enable_thinking: false } }
            : {})
        }
    const stream = this.client.chat.completions.stream(
      {
        model: this.model,
        messages: outgoing,
        tools: tools.length > 0 ? tools : undefined,
        tool_choice: tools.length > 0 ? 'auto' : undefined,
        ...serverParams
      },
      { signal }
    )
    // Report the request to the Monitoring view. Only Lemonade keeps /stats, and
    // an Omni collection is run by the server's own loop, which doesn't update
    // it, so the other requests are counted here; the rest just feed the
    // "generating" state and live rate.
    const tracked = this.inference.begin(
      !this.adapter && !this.collectionKinds.get(this.model),
      JSON.stringify(outgoing)
    )
    // Stop a request that loops or goes silent. Both abort the stream, which makes
    // the server stop generating, and are reported as their own errors below. An
    // Omni collection answers in one piece after the server's own loop, so silence
    // is normal for it and it is not watched.
    const watched = !this.collectionKinds.get(this.model)
    const contentWatch = new RepetitionWatch()
    const reasoningWatch = new RepetitionWatch()
    let interruption = null as Error | null
    const interrupt = (err: Error): void => {
      if (interruption) return
      interruption = err
      stream.controller.abort()
    }
    // Reading the prompt comes before the first token, and the tool definitions are
    // often the largest part of it.
    const promptChars = JSON.stringify(outgoing).length + (tools.length > 0 ? JSON.stringify(tools).length : 0)
    const firstTokenSeconds = Math.min(
      FIRST_TOKEN_MAX_SECONDS,
      FIRST_TOKEN_BASE_SECONDS + Math.floor(promptChars / 4 / 50)
    )
    let started = false
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    const armStallTimer = (): void => {
      if (!watched || this.stallSeconds <= 0) return
      clearTimeout(stallTimer)
      const seconds = started ? this.stallSeconds : Math.max(firstTokenSeconds, this.stallSeconds)
      stallTimer = setTimeout(
        () => interrupt(new StallError(started ? 'idle' : 'first-token', seconds)),
        seconds * 1000
      )
    }
    armStallTimer()
    // Accumulate the model's chain-of-thought ourselves. Reasoning models served
    // by llama.cpp / OGA (e.g. Qwen3) stream their thinking in a non-standard
    // `reasoning_content` (or `reasoning`) delta field. The OpenAI SDK's stream
    // accumulator only *concatenates* the standard delta fields (content,
    // tool_calls, ...); unknown fields are Object.assign'd, so each chunk
    // OVERWRITES the previous , finalChatCompletion() would surface at most the
    // last token. So we append the fragments here and reattach the full text to
    // the final message below, where the agent loop's splitReasoning() reads it.
    let reasoning = ''
    let displayBuffer = ''
    let insideInlineThink = false
    const filterInlineThink = (input: string, final = false): void => {
      displayBuffer += input
      let visible = ''
      for (;;) {
        const tag = insideInlineThink ? /<\/think>/i : /<think>/i
        const match = tag.exec(displayBuffer)
        if (match) {
          if (!insideInlineThink) visible += displayBuffer.slice(0, match.index)
          displayBuffer = displayBuffer.slice(match.index + match[0].length)
          insideInlineThink = !insideInlineThink
          continue
        }
        if (insideInlineThink) {
          displayBuffer = final ? '' : displayBuffer.slice(-8)
        } else if (final) {
          visible += displayBuffer
          displayBuffer = ''
        } else {
          const hold = Math.min(7, displayBuffer.length)
          visible += hold === 0 ? displayBuffer : displayBuffer.slice(0, -hold)
          displayBuffer = hold === 0 ? '' : displayBuffer.slice(-hold)
        }
        break
      }
      if (visible) options.onTextDelta?.(visible)
    }
    stream.on('chunk', (chunk) => {
      started = true
      armStallTimer()
      const delta = chunk.choices[0]?.delta as
        | { content?: unknown; reasoning_content?: unknown; reasoning?: unknown }
        | undefined
      if (typeof delta?.content === 'string') {
        tracked.text(delta.content)
        filterInlineThink(delta.content)
        if (watched && contentWatch.feed(delta.content)) interrupt(new RepetitionError('content'))
      }
      for (const call of chunk.choices[0]?.delta?.tool_calls ?? []) {
        tracked.text(`${call.function?.name ?? ''}${call.function?.arguments ?? ''}`)
      }
      const thought =
        typeof delta?.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta?.reasoning === 'string'
            ? delta.reasoning
            : null
      if (thought !== null) {
        reasoning += thought
        tracked.text(thought)
        onReasoning?.(thought)
        if (watched && reasoningWatch.feed(thought)) interrupt(new RepetitionError('reasoning'))
      }
    })
    // If the caller aborts, tear the stream (and its socket) down immediately so
    // the server stops generating instead of running to completion unheard.
    const onAbort = (): void => stream.controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    this.liveStreams.add(stream.controller)
    let completed = false
    try {
      const response = await stream.finalChatCompletion()
      completed = true
      filterInlineThink('', true)
      const choice = response.choices[0]
      if (!choice) throw new Error('lemond returned no choices')
      // An Omni collection reports its failures as the assistant's own reply
      // (see parseCollectionError). Surface them as errors rather than letting
      // them be shown, saved to history, spoken, or used as a chat title.
      if (this.collectionKinds.get(this.model) && !choice.message.tool_calls?.length) {
        const reason = parseCollectionError(choice.message.content)
        if (reason) {
          console.warn(`[lemonade] Omni model "${this.model}" answered with an error: ${reason}`)
          throw this.collectionFailure(reason)
        }
      }
      // Reattach our fully-accumulated reasoning (the SDK reassembly drops it).
      // Authoritative: our concatenation is the complete text, so always prefer it.
      if (reasoning.trim()) {
        ;(choice.message as { reasoning_content?: string }).reasoning_content = reasoning
      }
      return choice
    } catch (err) {
      // The abort we raised ourselves surfaces as a generic "request was aborted";
      // report the real reason instead, unless the caller's own abort came first.
      if (interruption && !signal?.aborted) throw interruption
      const overflow = parseContextOverflow(err instanceof Error ? err.message : String(err))
      if (overflow) {
        // Believe the server's real window so later budget checks compact in time.
        if (this.adapter) {
          this.serverContext = {
            model: this.model,
            size: overflow.available,
            source: 'server',
            max: this.serverContext?.max,
            reported: true,
            at: Date.now()
          }
        } else {
          this.cachedServerContext = overflow.available
          this.contextOverride = undefined
        }
      }
      // The model may have been removed or replaced on the server.
      if (err instanceof OpenAI.APIError && err.status === 404) this.modelChecked = false
      throw err
    } finally {
      clearTimeout(stallTimer)
      tracked.end(completed)
      signal?.removeEventListener('abort', onAbort)
      this.liveStreams.delete(stream.controller)
    }
  }

  /**
   * Force stop: drop every chat stream this app has open so the server stops
   * generating for them. Returns how many were aborted.
   */
  abortInference(): number {
    const streams = [...this.liveStreams]
    this.liveStreams.clear()
    for (const controller of streams) controller.abort()
    return streams.length
  }

  /**
   * What the server is doing right now, from /health: the models it reports as
   * busy or streaming (whoever the client is). `online` is false when /health
   * can't be read.
   */
  async getActivity(timeoutMs = 3000): Promise<ServerActivity> {
    await this.ensureServer()
    // Only Lemonade says which models are busy.
    if (this.adapter || this.blocked) return { online: await this.health(timeoutMs), busy: [] }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`${this.baseURL}/health`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: controller.signal
      })
      if (!response.ok) return { online: false, busy: [] }
      const body = (await response.json()) as HealthResponse
      const busy = (body.all_models_loaded ?? [])
        .filter((m) => m.is_busy || m.is_streaming)
        .map((m) => ({ model: m.model_name ?? 'unknown', type: m.type }))
      return { online: true, busy }
    } catch {
      return { online: false, busy: [] }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Compress a slice of conversation into a structured summary the agent can
   * carry forward in place of the raw messages. Runs a plain (tool-free) chat
   * completion so it can't trigger side effects. `priorSummary` folds an earlier
   * compaction back in so summaries don't accumulate as the chat grows. The
   * transcript it reads names every tool call and shortens every result, and is
   * cut to fit the window, so summarizing a huge conversation cannot itself
   * overflow.
   */
  async summarize(
    messages: ChatCompletionMessageParam[],
    priorSummary?: string,
    signal?: AbortSignal
  ): Promise<string> {
    const { size } = await this.resolveContextSize()
    const transcript = renderTranscript(messages, { maxChars: Math.floor(size * 4 * 0.6) })
    const body =
      (priorSummary ? `Summary of the conversation so far:\n${priorSummary}\n\n` : '') +
      `Newer messages to fold in:\n${transcript}`
    const choice = await this.chat(
      [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: body }
      ],
      [],
      signal,
      undefined,
      { maxTokens: 1_500, enableThinking: false }
    )
    return choice.message.content?.trim() ?? ''
  }

  /**
   * Ask the model for a short, specific conversation title. Best-effort: on any
   * failure the caller falls back to a trimmed first user message, so a slow or
   * offline server never blocks saving a session.
   */
  async generateTitle(
    messages: ChatCompletionMessageParam[],
    signal?: AbortSignal
  ): Promise<string> {
    const snippet = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(0, 4)
      .map((m) => {
        const content =
          typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
        return `${m.role.toUpperCase()}: ${content}`
      })
      .join('\n')
      .slice(0, 2000)
    const choice = await this.chat(
      [
        {
          role: 'system',
          content:
            'Generate a short, specific title (3 to 6 words) for the conversation. Reply ' +
            'with only the title: no quotes, no trailing punctuation, no "Title:" prefix.'
        },
        { role: 'user', content: snippet }
      ],
      [],
      signal,
      undefined,
      // A title needs no reasoning, and it would hold up the next turn.
      { enableThinking: false }
    )
    const raw = choice.message.content?.trim() ?? ''
    // Strip wrapping quotes and any trailing period the model adds anyway.
    return raw.replace(/^["'\s]+|["'\s.]+$/g, '').slice(0, 60)
  }

  /**
   * Pick the *downloaded* model of `type` ('tts' | 'transcription') to use for a
   * feature. `preferred` (from config) wins when it's downloaded (compared
   * case-insensitively); otherwise another downloaded model of the same family,
   * then any downloaded one. The choice is cached for a few minutes. If the
   * server can't be reached, or knows no model of that type at all, `preferred`
   * is returned unchanged so the request itself reports the real problem.
   *
   * A model that isn't downloaded is never chosen: the server would download it
   * *inside* the request, so speech or dictation would hang for as long as that
   * takes. This used to pick the first catalogue entry of the type, which after
   * the server added Moonshine speech models (listed ahead of Whisper) meant a
   * ~1 GB download on every first dictation. Throws a clear error when models of
   * the type exist but none is downloaded.
   */
  private async resolveAudioModel(
    feature: 'tts' | 'stt',
    preferred: string
  ): Promise<string> {
    await this.ensureServer()
    this.assertAllowed()
    if (this.adapter) throw new Error('Speech needs a Lemonade server.')
    const cached = this.resolvedAudioModels.get(feature)
    if (cached && Date.now() - cached.at < AUDIO_MODEL_TTL_MS) return cached.id
    const type = feature === 'tts' ? 'tts' : 'transcription'
    const models = await this.listModels()
    const ofType = models.filter((m) => m.type === type)
    if (ofType.length === 0) return preferred
    const chosen = pickDownloadedModel(models, type, preferred)
    if (!chosen) {
      const known = ofType.find((m) => m.id.toLowerCase() === preferred.toLowerCase()) ?? ofType[0]
      const kind = feature === 'tts' ? 'text-to-speech' : 'speech-to-text'
      throw new Error(
        `No ${kind} model is downloaded on the Lemonade server. Open Models and download one ` +
          `(for example ${known.id}${known.sizeGb ? `, ${known.sizeGb} GB` : ''}).`
      )
    }
    this.resolvedAudioModels.set(feature, { id: chosen.id, at: Date.now() })
    if (chosen.id !== preferred) {
      console.warn(
        `[${feature}] configured model "${preferred}" isn't downloaded; using "${chosen.id}" instead`
      )
    }
    return chosen.id
  }

  /**
   * Synthesize speech via lemond's OpenAI-compatible /v1/audio/speech endpoint
   * (backed by Kokoro TTS). Returns base64-encoded audio bytes plus the format
   * so the renderer can wrap them in the right MIME type. `stream=true` isn't
   * needed here , replies are short and we play them as one clip. The model id
   * is resolved against the server so a stale/renamed voice can't silently
   * break playback.
   */
  async speak(
    text: string,
    model: string,
    voice: string,
    format: string
  ): Promise<{ base64: string; format: string }> {
    const resolvedModel = await this.resolveAudioModel('tts', model)
    const response = await this.client.audio.speech.create({
      model: resolvedModel,
      voice: voice as never, // lemond accepts backend voice ids beyond the SDK's enum
      input: text,
      response_format: format as never
    })
    const bytes = Buffer.from(await response.arrayBuffer())
    return { base64: bytes.toString('base64'), format }
  }

  /**
   * Transcribe recorded audio via lemond's OpenAI-compatible
   * /v1/audio/transcriptions endpoint (backed by Whisper). `audioBase64` holds
   * the raw recording bytes (typically WebM/Opus from the browser's
   * MediaRecorder) and `mimeType` its content type, used to pick a sensible
   * filename extension so the server can decode it. The model id is resolved
   * against the server so a stale/renamed model can't silently break dictation.
   */
  async transcribe(
    audioBase64: string,
    mimeType: string,
    model: string,
    signal?: AbortSignal
  ): Promise<string> {
    const resolvedModel = await this.resolveAudioModel('stt', model)
    const bytes = Buffer.from(audioBase64, 'base64')
    const ext = mimeType.includes('webm')
      ? 'webm'
      : mimeType.includes('ogg')
        ? 'ogg'
        : mimeType.includes('wav')
          ? 'wav'
          : mimeType.includes('mp4') || mimeType.includes('mp4a') || mimeType.includes('m4a')
            ? 'mp4'
            : mimeType.includes('mpeg') || mimeType.includes('mp3')
              ? 'mp3'
              : 'webm'
    const file = await toFile(bytes, `speech.${ext}`, { type: mimeType || 'audio/webm' })
    const response = await this.client.audio.transcriptions.create(
      {
        model: resolvedModel,
        file
      },
      { signal }
    )
    return response.text ?? ''
  }
}
