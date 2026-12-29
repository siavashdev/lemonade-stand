import { describe, expect, it, vi } from 'vitest'
import type { DownloadJob, ModelInfo } from '../src/shared/types'
import { ModelControl } from '../src/main/remote/models'

const model = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo =>
  ({ id, type: 'llm', labels: [], downloaded: true, loaded: false, agentReady: true, omni: false, active: false, ...extra })
const job = (modelName: string, status: DownloadJob['status']): DownloadJob =>
  ({ id: `model:${modelName}`, modelName, status, running: status === 'downloading', percent: 10, bytesDownloaded: 1, bytesTotal: 10, complete: status === 'completed' })

function harness() {
  let working = false
  let jobs: DownloadJob[] = []
  let finish: (result: { ok: boolean; error?: string }) => void = () => {}
  const deps = {
    list: async () => [model('here', { systemPrompt: 'secret' }), model('not-here', { downloaded: false })],
    load: vi.fn(() => new Promise<{ ok: boolean; error?: string }>((resolve) => { finish = resolve })),
    unload: vi.fn(async () => ({ ok: true })),
    downloads: async () => jobs,
    download: vi.fn(async (_id: string) => {}),
    controlDownload: vi.fn(async (_jobId: string, _action: string) => {}),
    working: () => working,
    changed: vi.fn()
  }
  return { control: new ModelControl(deps), deps, work: (value: boolean) => { working = value }, queue: (value: DownloadJob[]) => { jobs = value }, finish: (result: { ok: boolean; error?: string }) => finish(result) }
}

describe('model changes from the phone', () => {
  it('lists the catalogue without prompts, and only unfinished downloads', async () => {
    const { control, queue } = harness()
    queue([job('a', 'downloading'), job('b', 'paused'), job('c', 'completed'), job('d', 'cancelled')])
    const state = await control.state()
    expect(state.models.map((m) => m.id)).toEqual(['here', 'not-here'])
    expect(state.downloads.map((j) => j.modelName)).toEqual(['a', 'b'])
    expect(JSON.stringify(state)).not.toContain('secret')
  })

  it('downloads only what is missing, even while a chat runs, and controls only real jobs', async () => {
    const { control, deps, work, queue } = harness()
    work(true)
    expect((await control.download('download', 'here')).ok).toBe(false)
    expect((await control.download('download', 'made-up')).ok).toBe(false)
    expect((await control.download('download', 'not-here')).ok).toBe(true)
    expect(deps.download.mock.calls).toEqual([['not-here']])
    expect((await control.download('cancel', 'not-here')).ok).toBe(false)

    queue([job('not-here', 'downloading')])
    await control.download('download', 'not-here')
    expect(deps.download).toHaveBeenCalledTimes(1)
    await control.download('pause', 'not-here')
    queue([job('not-here', 'paused')])
    await control.download('download', 'not-here')
    expect(deps.download).toHaveBeenCalledTimes(2)
    await control.download('cancel', 'not-here')
    expect(deps.controlDownload.mock.calls).toEqual([['model:not-here', 'pause'], ['model:not-here', 'cancel'], ['model:not-here', 'remove']])

    deps.download.mockRejectedValueOnce(new Error('disk full'))
    queue([])
    expect(await control.download('download', 'not-here')).toEqual({ ok: false, error: 'disk full' })
  })

  it('never changes the model under running work, and never loads one that is missing', async () => {
    const { control, deps, work } = harness()
    work(true)
    expect((await control.start('load', 'here')).ok).toBe(false)
    expect((await control.start('unload', 'here')).ok).toBe(false)
    work(false)
    expect((await control.start('load', 'not-here')).ok).toBe(false)
    expect(deps.load).not.toHaveBeenCalled()
    expect(deps.unload).not.toHaveBeenCalled()
    expect(control.changing).toBe(false)
  })

  it('allows one change at a time, including one made on the computer', async () => {
    const { control, deps, finish } = harness()
    const [first, second] = await Promise.all([control.start('load', 'here'), control.start('load', 'here')])
    expect([first.ok, second.ok]).toEqual([true, false])
    expect((await control.state()).changing).toEqual({ id: 'here', action: 'load' })
    finish({ ok: false, error: 'out of memory' })
    await vi.waitFor(() => expect(control.changing).toBe(false))
    expect((await control.state()).error).toBe('out of memory')
    expect(deps.changed).toHaveBeenCalledTimes(1)

    let release: () => void = () => {}
    const onComputer = control.track(() => new Promise<void>((resolve) => { release = resolve }))
    expect((await control.start('unload', 'here')).ok).toBe(false)
    release()
    await onComputer
    expect((await control.start('unload', 'here')).ok).toBe(true)
  })
})
