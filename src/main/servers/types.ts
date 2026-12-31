// What the client needs from a server that isn't Lemonade. Lemonade's own calls
// stay in lemonade/client.ts.
import type { DownloadJob } from '@shared/types'

/** One model a server offers. Undefined means the server doesn't say. */
export interface ServerModel {
  id: string
  /** Shorter name to show when the id is unwieldy. */
  name?: string
  /** False for embedding and other models that can't hold a conversation. */
  chat: boolean
  tools?: boolean
  vision?: boolean
  thinking?: boolean
  maxContextWindow?: number
  sizeGb?: number
  loaded?: boolean
}

export interface ContextWindow {
  /** Tokens the model is being served with. */
  size?: number
  /** The most the model supports. */
  max?: number
}

export interface ServerAdapter {
  readonly kind: 'ollama' | 'openai'
  /** Null when the server can't be asked. */
  listModels(): Promise<ServerModel[] | null>
  /** `load` lets the adapter load the model to find out. */
  contextWindow(model: string, load: boolean): Promise<ContextWindow>
  /** The chat request fields that differ between servers. */
  chatParams(replyCap: number, thinking: boolean): Record<string, unknown>
  /** Absent when the server can't load or unload on request. Both throw on failure. */
  loadModel?(model: string, signal: AbortSignal): Promise<void>
  unloadModel?(model: string): Promise<void>
  /** Absent when the server doesn't support deleting models from disk. */
  deleteModel?(model: string): Promise<void>
  downloads?: {
    start(model: string): DownloadJob
    list(): DownloadJob[]
    control(id: string, action: 'pause' | 'cancel' | 'remove'): void
    abortAll(): void
  }
}

export interface AdapterConnection {
  /** The OpenAI-compatible base URL, without a trailing slash. */
  baseUrl: string
  headers: Record<string, string>
}

/** The address with its API prefix (`/v1`, `/api/v1`) removed. */
export function serverRoot(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/(api\/v1|v1|api)$/i, '')
}

/** GET `url`, or POST `body` to it, and read the JSON reply. Throws on failure. */
export async function requestJson<T>(
  url: string,
  headers: Record<string, string>,
  options: { body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<T> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 5000)
  const response = await fetch(url, {
    method: options.body === undefined ? 'GET' : 'POST',
    headers:
      options.body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`Server returned ${response.status}: ${detail || response.statusText}`)
  }
  return (await response.json()) as T
}
