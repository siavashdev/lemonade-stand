// Any server with an OpenAI-compatible API (llama.cpp, vLLM, LM Studio, ...).
// Only /models and chat are standard, so anything else is read when it's offered.
import {
  requestJson,
  type AdapterConnection,
  type ServerAdapter,
  type ServerModel
} from './types'

interface Entry {
  id?: string
  /** vLLM: the window the model is served with. */
  max_model_len?: number
  max_context_length?: number
  /** llama.cpp. */
  meta?: { n_ctx?: number; n_ctx_train?: number; size?: number } | null
  architecture?: { input_modalities?: string[] }
}

const NOT_CHAT = /embed|rerank|whisper|kokoro|(^|[-_/])tts([-_/]|$)/i

/** llama.cpp names a model by its file path. */
function shortName(id: string): string | undefined {
  return /\.gguf$/i.test(id) && /[\\/]/.test(id) ? id.split(/[\\/]/).pop() : undefined
}

export function openAiAdapter({ baseUrl, headers }: AdapterConnection): ServerAdapter {
  const entries = async (): Promise<Entry[] | null> => {
    try {
      const body = await requestJson<{ data?: Entry[] }>(`${baseUrl}/models`, headers)
      return Array.isArray(body.data) ? body.data : null
    } catch {
      return null
    }
  }

  return {
    kind: 'openai',

    async listModels(): Promise<ServerModel[] | null> {
      const list = await entries()
      if (!list) return null
      return list.flatMap((e) => {
        if (!e.id) return []
        const name = shortName(e.id)
        const inputs = e.architecture?.input_modalities
        return [
          {
            id: e.id,
            name,
            chat: !NOT_CHAT.test(name ?? e.id),
            vision: inputs ? inputs.includes('image') : undefined,
            maxContextWindow: e.meta?.n_ctx_train ?? e.max_context_length,
            sizeGb: e.meta?.size ? e.meta.size / 1e9 : undefined
          }
        ]
      })
    },

    async contextWindow(model) {
      const entry = (await entries())?.find((e) => e.id === model)
      return {
        size: entry?.meta?.n_ctx || entry?.max_model_len || undefined,
        max: entry?.meta?.n_ctx_train || entry?.max_context_length || undefined
      }
    },

    // `max_tokens` is the name every compatible server takes.
    chatParams: (replyCap, thinking) => ({
      max_tokens: replyCap > 0 ? replyCap : undefined,
      ...(thinking ? {} : { chat_template_kwargs: { enable_thinking: false } })
    })
  }
}
