import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BusyIndicator, FRAME_COUNT, PROGRESS_INDETERMINATE, PROGRESS_NONE } from '../src/main/busy'

function makeHost() {
  return {
    setProgress: vi.fn<(value: number) => void>(),
    setFrame: vi.fn<(index: number | null) => void>(),
    setBadge: vi.fn<(count: number) => void>()
  }
}

describe('BusyIndicator', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('animates the icon on Windows/macOS and stops when the last task ends', () => {
    const host = makeHost()
    const busy = new BusyIndicator(host, 'win32')
    const release = busy.begin()
    expect(host.setProgress).toHaveBeenLastCalledWith(PROGRESS_INDETERMINATE)
    expect(host.setFrame).toHaveBeenLastCalledWith(0)

    vi.advanceTimersByTime(150 * (FRAME_COUNT + 1))
    expect(host.setFrame).toHaveBeenLastCalledWith(1)

    release()
    expect(busy.active).toBe(false)
    expect(host.setProgress).toHaveBeenLastCalledWith(PROGRESS_NONE)
    expect(host.setFrame).toHaveBeenLastCalledWith(null)
    host.setFrame.mockClear()
    vi.advanceTimersByTime(5000)
    expect(host.setFrame).not.toHaveBeenCalled()
  })

  it('stays busy until every overlapping task has finished, and release is idempotent', () => {
    const host = makeHost()
    const busy = new BusyIndicator(host, 'darwin')
    const turn = busy.begin()
    const pour = busy.begin()
    turn()
    turn()
    expect(busy.active).toBe(true)
    expect(host.setProgress).not.toHaveBeenCalledWith(PROGRESS_NONE)
    pour()
    expect(busy.active).toBe(false)
    expect(host.setProgress).toHaveBeenLastCalledWith(PROGRESS_NONE)
  })

  it('sweeps a determinate bar and badges the task count on Linux, without swapping icons', () => {
    const host = makeHost()
    const busy = new BusyIndicator(host, 'linux')
    const first = busy.begin()
    const second = busy.begin()
    expect(host.setBadge).toHaveBeenLastCalledWith(2)

    vi.advanceTimersByTime(250)
    const value = host.setProgress.mock.calls.at(-1)?.[0] ?? -1
    expect(value).toBeGreaterThan(0)
    expect(value).toBeLessThan(1)

    second()
    expect(host.setBadge).toHaveBeenLastCalledWith(1)
    first()
    expect(host.setBadge).toHaveBeenLastCalledWith(0)
    expect(host.setProgress).toHaveBeenLastCalledWith(PROGRESS_NONE)
    expect(host.setFrame).not.toHaveBeenCalledWith(0)
  })

  it('keeps running when the OS calls throw', () => {
    const host = makeHost()
    host.setProgress.mockImplementation(() => {
      throw new Error('no taskbar')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const busy = new BusyIndicator(host, 'win32')
    const release = busy.begin()
    expect(() => release()).not.toThrow()
    expect(busy.active).toBe(false)
  })
})
