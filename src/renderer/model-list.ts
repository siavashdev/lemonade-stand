import type { DownloadJob, ModelInfo } from '@shared/types'

// A job is in flight (running or paused) until it completes, fails or is cancelled.
export function isDownloadInFlight(job: DownloadJob | undefined): boolean {
  return !!job && !job.complete && job.status !== 'cancelled' && job.status !== 'error'
}

// Pulls the models being downloaded out of the catalogue, to list them first.
export function splitDownloading(
  models: ModelInfo[],
  downloads: Record<string, DownloadJob>
): { downloading: ModelInfo[]; rest: ModelInfo[] } {
  const downloading: ModelInfo[] = []
  const rest: ModelInfo[] = []
  for (const model of models) {
    ;(isDownloadInFlight(downloads[model.id]) ? downloading : rest).push(model)
  }
  return { downloading, rest }
}

export function groupModels(models: ModelInfo[]): {
  loaded: ModelInfo[]
  llms: ModelInfo[]
  others: ModelInfo[]
} {
  const llms = models
    .filter((model) => model.type === 'llm')
    .sort((a, b) => {
      if (a.omni !== b.omni) return a.omni ? -1 : 1
      if (a.agentReady !== b.agentReady) return a.agentReady ? -1 : 1
      return a.id.localeCompare(b.id)
    })
  const others = models.filter((model) => model.type !== 'llm')
  return {
    loaded: [...llms, ...others].filter((model) => model.loaded),
    llms: llms.filter((model) => !model.loaded),
    others: others.filter((model) => !model.loaded)
  }
}
