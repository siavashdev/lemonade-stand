import type { ServerKind } from '@shared/servers'
import type { DownloadJob, ModelInfo } from '@shared/types'
import type { DownloadAction, ModelAction, RemoteModels } from '@shared/remote'

interface Dependencies {
  /** The kind of model server in use; absent means Lemonade. */
  server?(): ServerKind
  list(): Promise<ModelInfo[]>
  load(id: string): Promise<{ ok: boolean; error?: string }>
  unload(id: string): Promise<{ ok: boolean; error?: string }>
  downloads(): Promise<DownloadJob[]>
  /** Starts the download, or carries on a paused or failed one. */
  download(id: string): Promise<unknown>
  controlDownload(jobId: string, action: 'pause' | 'cancel' | 'remove'): Promise<void>
  /** A chat, compaction or Pitcher is using the model right now. */
  working(): boolean
  /** A change asked for by the phone has finished. */
  changed(): void
}

const unfinished = (job: DownloadJob): boolean => !job.complete && job.status !== 'completed' && job.status !== 'cancelled'

/** Models, as the phone may manage them. Loads go one at a time and never under running
 * work; they carry on if the phone locks, so the phone asks how it went. Downloads
 * belong to the Lemonade server and don't disturb anything that is running. */
export class ModelControl {
  private change: RemoteModels['changing']
  private error: string | undefined
  private onComputer = 0

  constructor(private readonly deps: Dependencies) {}

  get changing(): boolean {
    return !!this.change || this.onComputer > 0
  }

  /** Counts a change made on the computer, so the phone doesn't cut across it. */
  async track<T>(task: () => Promise<T>): Promise<T> {
    this.onComputer++
    try {
      return await task()
    } finally {
      this.onComputer--
    }
  }

  async state(): Promise<RemoteModels> {
    const [list, downloads] = await Promise.all([this.deps.list(), this.deps.downloads()])
    return {
      server: this.deps.server?.(),
      models: list.map(({ systemPrompt: _systemPrompt, components: _components, ...model }) => model),
      downloads: this.deps.server?.() === 'ollama' ? [] : downloads.filter(unfinished),
      busy: this.deps.working(),
      ...(this.change ? { changing: this.change } : {}),
      ...(this.error ? { error: this.error } : {})
    }
  }

  async download(action: DownloadAction, id: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const job = (await this.deps.downloads()).find((j) => j.modelName === id && unfinished(j))
      if (this.deps.server?.() === 'ollama') {
        return { ok: false, error: 'Manage Ollama downloads in the desktop Models panel.' }
      }
      if (action === 'download') {
        if (job && (job.running || job.status === 'downloading')) return { ok: true }
        if (!(await this.deps.list()).some((m) => m.id === id && !m.downloaded)) {
          return { ok: false, error: 'That model is not available to download.' }
        }
        await this.deps.download(id)
        return { ok: true }
      }
      if (!job) return { ok: false, error: 'That download is no longer running.' }
      await this.deps.controlDownload(job.id, action)
      if (action === 'cancel') await this.deps.controlDownload(job.id, 'remove')
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async start(action: ModelAction, id: string): Promise<{ ok: boolean; error?: string }> {
    if (this.changing) return { ok: false, error: 'A model is already being changed.' }
    if (this.deps.working()) return { ok: false, error: 'Wait for the running chat or Pitcher to finish.' }
    // Claimed before the first await, so two requests can't both get through.
    this.change = { id, action }
    this.error = undefined
    try {
      if (!(await this.deps.list()).some((m) => m.id === id && m.downloaded)) {
        this.change = undefined
        return { ok: false, error: 'That model is not downloaded on the computer.' }
      }
    } catch (error) {
      this.change = undefined
      throw error
    }
    void this.run(action, id)
    return { ok: true }
  }

  private async run(action: ModelAction, id: string): Promise<void> {
    try {
      const result = await (action === 'load' ? this.deps.load(id) : this.deps.unload(id))
      if (!result.ok) this.error = result.error ?? 'The model could not be changed.'
    } catch (error) {
      this.error = String(error)
    } finally {
      this.change = undefined
      this.deps.changed()
    }
  }
}
