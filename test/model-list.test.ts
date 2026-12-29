import { describe, expect, it } from 'vitest'
import type { DownloadJob, ModelInfo } from '@shared/types'
import { groupModels, splitDownloading } from '../src/renderer/model-list'

function model(id: string, overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    type: 'llm',
    labels: [],
    downloaded: true,
    loaded: false,
    agentReady: false,
    omni: false,
    active: false,
    ...overrides
  }
}

describe('groupModels', () => {
  it('puts all loaded modalities first without duplicating them in the catalog', () => {
    const models = [
      model('normal'),
      model('loaded-audio', { type: 'audio', loaded: true }),
      model('loaded-chat', { loaded: true }),
      model('other-audio', { type: 'audio' }),
      model('recommended', { omni: true })
    ]
    const groups = groupModels(models)
    expect(groups.loaded.map((m) => m.id)).toEqual(['loaded-chat', 'loaded-audio'])
    expect(groups.llms.map((m) => m.id)).toEqual(['recommended', 'normal'])
    expect(groups.others.map((m) => m.id)).toEqual(['other-audio'])
    expect(models.map((m) => m.id)).toEqual([
      'normal', 'loaded-audio', 'loaded-chat', 'other-audio', 'recommended'
    ])
  })

  it('pulls out running and paused downloads, but not finished or failed ones', () => {
    const job = (status: DownloadJob['status']): DownloadJob => ({
      id: status,
      modelName: status,
      status,
      running: status === 'downloading',
      percent: 0,
      bytesDownloaded: 0,
      bytesTotal: 0,
      complete: status === 'completed'
    })
    const statuses = ['completed', 'downloading', 'error', 'paused', 'cancelled'] as const
    const models = statuses.map((status) => model(status, { downloaded: false }))
    const downloads = Object.fromEntries(statuses.map((status) => [status, job(status)]))
    const split = splitDownloading(models, downloads)
    expect(split.downloading.map((m) => m.id)).toEqual(['downloading', 'paused'])
    expect(split.rest.map((m) => m.id)).toEqual(['completed', 'error', 'cancelled'])
  })

  it('moves models between groups as their loaded state changes', () => {
    const item = model('chat', { agentReady: true })
    expect(groupModels([item]).llms).toEqual([item])
    const loaded = { ...item, loaded: true }
    expect(groupModels([loaded])).toEqual({ loaded: [loaded], llms: [], others: [] })
    expect(groupModels([])).toEqual({ loaded: [], llms: [], others: [] })
  })
})
