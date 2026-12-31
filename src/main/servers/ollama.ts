// Ollama: chat goes through its OpenAI routes; models, context size and loading
// through its own /api routes.
import {
  requestJson,
  serverRoot,
  type AdapterConnection,
  type ContextWindow,
  type ServerAdapter,
  type ServerModel
} from './types'

interface Tag {
  name?: string
  size?: number
  /** Set on cloud models, which run on ollama.com. */
  remote_host?: string
  remote_model?: string
  capabilities?: string[]
  details?: { context_length?: number }
}

interface Running {
  name?: string
  context_length?: number
}

interface Shown {
  capabilities?: string[]
  model_info?: Record<string, unknown>
  serving_context_length?: number | string
  remote_host?: string
}

const LOAD_TIMEOUT_MS = 300_000

/** Ollama lists `name:latest` for a model asked for as `name`. */
const same = (listed: string | undefined, id: string): boolean =>
  listed === id || listed === `${id}:latest`

export function ollamaAdapter({ baseUrl, headers }: AdapterConnection): ServerAdapter {
  const root = serverRoot(baseUrl)
  const tags = async (): Promise<Tag[]> =>
    (await requestJson<{ models?: Tag[] }>(`${root}/api/tags`, headers)).models ?? []
  const running = async (): Promise<Running[]> =>
    (await requestJson<{ models?: Running[] }>(`${root}/api/ps`, headers).catch(() => null))
      ?.models ?? []
  const show = (model: string): Promise<Shown | null> =>
    requestJson<Shown>(`${root}/api/show`, headers, { body: { model } }).catch(() => null)

  const generate = async (body: object, signal?: AbortSignal): Promise<void> => {
    await requestJson(`${root}/api/generate`, headers, {
      body: { ...body, stream: false },
      signal,
      timeoutMs: LOAD_TIMEOUT_MS
    })
  }

  const loadedSize = async (model: string): Promise<number | undefined> =>
    (await running()).find((m) => same(m.name, model))?.context_length

  return {
    kind: 'ollama',

    async listModels(): Promise<ServerModel[] | null> {
      let list: Tag[]
      try {
        list = await tags()
      } catch {
        return null
      }
      const loaded = await running()
      const models = await Promise.all(
        list.map(async (tag): Promise<ServerModel | null> => {
          if (!tag.name || tag.remote_host || tag.remote_model) return null
          // Older Ollama leaves capabilities out of the list.
          const capabilities = tag.capabilities ?? (await show(tag.name))?.capabilities
          return {
            id: tag.name,
            chat: capabilities ? capabilities.includes('completion') : true,
            tools: capabilities?.includes('tools'),
            vision: capabilities?.includes('vision'),
            thinking: capabilities?.includes('thinking'),
            maxContextWindow: tag.details?.context_length,
            sizeGb: tag.size ? tag.size / 1e9 : undefined,
            loaded: loaded.some((m) => m.name === tag.name)
          }
        })
      )
      return models.filter((model): model is ServerModel => model !== null)
    },

    async contextWindow(model, load): Promise<ContextWindow> {
      const shown = await show(model)
      const max = Object.entries(shown?.model_info ?? {}).find(([key]) =>
        key.endsWith('.context_length')
      )?.[1]
      const window: ContextWindow = { max: typeof max === 'number' ? max : undefined }
      window.size =
        (await loadedSize(model)) || Number(shown?.serving_context_length) || undefined
      // Ollama only says what it serves once the model is loaded.
      if (!window.size && load && shown && !shown.remote_host) {
        await generate({ model }).catch(() => {})
        window.size = await loadedSize(model)
      }
      return window
    },

    chatParams: (replyCap, thinking) => ({
      max_completion_tokens: replyCap > 0 ? replyCap : undefined,
      // Ollama ignores chat_template_kwargs.
      ...(thinking ? {} : { reasoning_effort: 'none' })
    }),

    loadModel: (model, signal) => generate({ model }, signal),
    unloadModel: (model) => generate({ model, keep_alive: 0 })
  }
}
