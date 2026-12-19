import type { ModelInfo } from '@shared/types'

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
