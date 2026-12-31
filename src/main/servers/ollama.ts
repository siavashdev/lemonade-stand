// Ollama: chat goes through its OpenAI routes; models, context size and loading
// through its own /api routes.
import type { DownloadJob } from '@shared/types'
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

interface PullUpdate {
  status?: string
  error?: string
  digest?: string
  total?: number
  completed?: number
}

async function pullModel(
  root: string,
  headers: Record<string, string>,
  job: DownloadJob,
  signal: AbortSignal
): Promise<void> {
  const response = await fetch(`${root}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ model: job.modelName, stream: true }),
    signal
  })
  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status}: ${(await response.text()) || response.statusText}`)
  }
  if (!response.body) throw new Error('Ollama did not return download progress.')

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  const layers = new Map<string, { total: number; completed: number }>()
  let pending = ''
  const update = (line: string): boolean => {
    if (!line.trim()) return false
    const progress = JSON.parse(line) as PullUpdate
    if (progress.error) throw new Error(progress.error)
    if (progress.status === 'success') return true
    const total = progress.total
    if (progress.digest && typeof total === 'number' && Number.isFinite(total) && total > 0) {
      layers.set(progress.digest, {
        total,
        completed: typeof progress.completed === 'number' && Number.isFinite(progress.completed)
          ? Math.min(total, Math.max(0, progress.completed))
          : 0
      })
      job.bytesTotal = 0
      job.bytesDownloaded = 0
      for (const layer of layers.values()) {
        job.bytesTotal += layer.total
        job.bytesDownloaded += layer.completed
      }
      // Ollama announces layers as it encounters them, not up front.
      job.percent = Math.min(99, Math.round(100 * job.bytesDownloaded / job.bytesTotal))
    }
    return false
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        if (update(pending)) return
        throw new Error('Ollama ended the download without reporting success.')
      }
      const lines = (pending + value).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) if (update(line)) return
    }
  } finally {
    // Don't let stream teardown mask a pull error or a user cancellation.
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function ollamaDownloads(root: string, headers: Record<string, string>): NonNullable<ServerAdapter['downloads']> {
  const jobs = new Map<string, { job: DownloadJob; controller: AbortController }>()
  return {
    start(model: string): DownloadJob {
      const modelName = typeof model === 'string' ? model.trim() : ''
      if (!modelName || /\s|:\/\//.test(modelName)) {
        throw new Error('Enter an Ollama model name such as qwen3.5:4b, not a URL.')
      }
      const id = `ollama:${modelName}`
      const current = jobs.get(id)
      if (current?.job.running) return { ...current.job }
      const controller = new AbortController()
      const job: DownloadJob = {
        id, modelName, status: 'downloading', running: true,
        percent: 0, bytesDownloaded: 0, bytesTotal: 0, complete: false
      }
      jobs.set(id, { job, controller })
      void pullModel(root, headers, job, controller.signal)
        .then(() => {
          if (controller.signal.aborted) return
          Object.assign(job, { percent: 100, status: 'completed', complete: true, running: false })
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return
          Object.assign(job, { status: 'error', running: false, error: error instanceof Error ? error.message : String(error) })
        })
      return { ...job }
    },
    list: () => [...jobs.values()].map(({ job }) => ({ ...job })),
    control(id, action) {
      if (action === 'pause') throw new Error('Ollama downloads support cancel, not pause.')
      const entry = jobs.get(id)
      if (!entry) return
      if (action === 'cancel') {
        if (!entry.job.running) return
        Object.assign(entry.job, { running: false, status: 'cancelled' })
        entry.controller.abort()
      } else if (!entry.job.running) {
        jobs.delete(id)
      }
    },
    abortAll() {
      for (const { controller } of jobs.values()) controller.abort()
      jobs.clear()
    }
  }
}

export function ollamaAdapter({ baseUrl, headers }: AdapterConnection): ServerAdapter {
  const root = serverRoot(baseUrl)
  const downloads = ollamaDownloads(root, headers)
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
    downloads,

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
    unloadModel: (model) => generate({ model, keep_alive: 0 }),
    async deleteModel(model) {
      if (downloads.list().some((job) => job.running && same(model, job.modelName))) {
        throw new Error('Cancel this model’s download or wait for it to finish before uninstalling.')
      }
      const response = await fetch(`${root}/api/delete`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ model }),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000)
      })
      if (!response.ok) {
        throw new Error(`Ollama returned ${response.status}: ${(await response.text()) || response.statusText}`)
      }
    }
  }
}
