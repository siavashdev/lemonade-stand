import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writePitchers } from '../src/main/config'
import { PitcherScheduler } from '../src/main/pitcher/scheduler'
import type { Pitcher } from '../src/shared/types'

describe('folder-triggered Pitchers', () => {
  let root: string
  let folder: string
  let scheduler: PitcherScheduler | undefined
  let pitcher: Pitcher

  beforeEach(() => {
    vi.useFakeTimers()
    root = mkdtempSync(join(tmpdir(), 'pitcher-schedule-'))
    folder = join(root, 'inbox')
    mkdirSync(folder)
    mkdirSync(join(root, 'config'))
    pitcher = {
      id: 'inbox', enabled: true, name: 'Inbox', prompt: 'Summarize each file',
      trigger: { type: 'folder', path: folder }, output: 'chat', allowedTools: []
    }
    writePitchers(root, [pitcher])
  })

  afterEach(() => {
    scheduler?.stop()
    scheduler = undefined
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  it('waits for settled new files and ignores existing files, edits and its own outputs', async () => {
    writeFileSync(join(folder, 'existing.txt'), 'already there')
    const pour = vi.fn(async () => {
      const finish = scheduler!.beginPour()
      writeFileSync(join(folder, 'output.txt'), 'created by the pour')
      finish()
    })
    scheduler = new PitcherScheduler(root, pour, () => false)
    scheduler.start()
    writeFileSync(join(folder, 'existing.txt'), 'edited')
    writeFileSync(join(folder, 'download.part'), 'partial')
    writeFileSync(join(folder, 'new.txt'), 'first chunk')
    await vi.advanceTimersByTimeAsync(1000)
    writeFileSync(join(folder, 'new.txt'), 'more bytes')
    await vi.advanceTimersByTimeAsync(1000)
    expect(pour).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(pour).toHaveBeenCalledExactlyOnceWith(pitcher, [join(folder, 'new.txt')])
    await vi.advanceTimersByTimeAsync(3000)
    expect(pour).toHaveBeenCalledTimes(1)
    renameSync(join(folder, 'download.part'), join(folder, 'download.txt'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(pour).toHaveBeenLastCalledWith(pitcher, [join(folder, 'download.txt')])
  })

  it('reports an unavailable folder and does not replay files found when it comes back', async () => {
    const status = vi.fn()
    const pour = vi.fn(async () => {})
    scheduler = new PitcherScheduler(root, pour, () => false, status)
    scheduler.start()
    rmSync(folder, { recursive: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(status).toHaveBeenLastCalledWith('inbox', expect.stringContaining('Cannot watch'))
    mkdirSync(folder)
    writeFileSync(join(folder, 'during-outage.txt'), 'skip')
    await vi.advanceTimersByTimeAsync(3000)
    expect(status).toHaveBeenLastCalledWith('inbox', undefined)
    expect(pour).not.toHaveBeenCalled()
  })

  it('queues arrivals for both watchers before a pour can rebase them', async () => {
    const secondFolder = join(root, 'second')
    mkdirSync(secondFolder)
    const second: Pitcher = {
      ...pitcher, id: 'second', trigger: { type: 'folder', path: secondFolder }
    }
    writePitchers(root, [pitcher, second])
    const pour = vi.fn(async () => scheduler!.beginPour()())
    scheduler = new PitcherScheduler(root, pour, () => false)
    scheduler.start()
    writeFileSync(join(folder, 'first.txt'), 'first')
    writeFileSync(join(secondFolder, 'second.txt'), 'second')
    await vi.advanceTimersByTimeAsync(3000)
    expect(pour.mock.calls).toEqual([
      [pitcher, [join(folder, 'first.txt')]],
      [second, [join(secondFolder, 'second.txt')]]
    ])
  })
})
