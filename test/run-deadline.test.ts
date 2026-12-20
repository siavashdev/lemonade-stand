import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RunDeadline, type DeadlineKind } from '../src/main/agent/deadline'
import { harness, say } from './helpers/scripted-agent'

const MINUTE = 60_000

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

function start(options: { idleMs?: number; ceilingMs?: number; busy?: () => boolean } = {}) {
  const expired: DeadlineKind[] = []
  const deadline = new RunDeadline({
    idleMs: options.idleMs ?? 10 * MINUTE,
    ceilingAt: Date.now() + (options.ceilingMs ?? 60 * MINUTE),
    busy: options.busy,
    onExpire: (kind) => expired.push(kind)
  })
  return { deadline, expired }
}

describe('RunDeadline', () => {
  it('gives up on a run that shows no sign of life, and says it was idle', () => {
    const { expired } = start()

    vi.advanceTimersByTime(10 * MINUTE - 1)
    expect(expired).toEqual([])
    vi.advanceTimersByTime(1)

    expect(expired).toEqual(['idle'])
  })

  it('starts the idle clock over at every sign of life, so a job that keeps working is not cut off', () => {
    const { deadline, expired } = start()

    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(9 * MINUTE)
      deadline.touch()
    }

    expect(expired).toEqual([])
  })

  it('does not call a run idle while something of it is working, and does once that ends', () => {
    let working = true
    const { expired } = start({ busy: () => working })

    vi.advanceTimersByTime(35 * MINUTE)
    expect(expired).toEqual([])

    working = false
    vi.advanceTimersByTime(10 * MINUTE)
    expect(expired).toEqual(['idle'])
  })

  it('stops a run at the ceiling whatever it is doing', () => {
    const { deadline, expired } = start({ busy: () => true })

    for (let i = 0; i < 7; i++) {
      vi.advanceTimersByTime(9 * MINUTE)
      deadline.touch()
    }

    expect(expired).toEqual(['ceiling'])
  })

  it('shares one ceiling between attempts: a retry only gets what is left of the hour', () => {
    const ceilingAt = Date.now() + 60 * MINUTE
    const expired: DeadlineKind[] = []
    const attempt = (): RunDeadline =>
      new RunDeadline({ idleMs: 30 * MINUTE, ceilingAt, busy: () => true, onExpire: (kind) => expired.push(kind) })

    const first = attempt()
    vi.advanceTimersByTime(50 * MINUTE)
    first.stop()
    attempt()

    vi.advanceTimersByTime(10 * MINUTE - 1)
    expect(expired).toEqual([])
    vi.advanceTimersByTime(1)

    // Ten minutes after the retry started, not sixty: the hour was one hour in all.
    expect(expired).toEqual(['ceiling'])
  })

  it('expires at once when the ceiling has already passed', () => {
    const expired: DeadlineKind[] = []
    new RunDeadline({ idleMs: MINUTE, ceilingAt: Date.now() - 1, onExpire: (kind) => expired.push(kind) })

    vi.advanceTimersByTime(0)

    expect(expired).toEqual(['ceiling'])
  })

  it('reports only the first deadline to run out, and nothing after stop()', () => {
    const { deadline, expired } = start({ idleMs: 5 * MINUTE, ceilingMs: 20 * MINUTE })
    vi.advanceTimersByTime(30 * MINUTE)
    expect(expired).toEqual(['idle'])

    const stopped = start()
    stopped.deadline.stop()
    vi.advanceTimersByTime(2 * 60 * MINUTE)
    expect(stopped.expired).toEqual([])
    deadline.touch()
    expect(expired).toEqual(['idle'])
  })
})

describe('the run hook of the agent', () => {
  it('tells a host when a model call starts and ends, so an unattended run can tell it is working', async () => {
    vi.useRealTimers()
    const seen: boolean[] = []
    const h = harness({ steps: [say('hello')] })

    await h.agent.run(h.history, () => {}, async () => true, undefined, undefined, undefined, undefined, undefined, {
      onModelCall: (inFlight) => seen.push(inFlight)
    })

    expect(seen).toEqual([true, false])
  })

  it('reports the end of a model call that failed, too', async () => {
    vi.useRealTimers()
    const seen: boolean[] = []
    const h = harness({ steps: [new Error('401 unauthorized')] })

    await h.agent.run(h.history, () => {}, async () => true, undefined, undefined, undefined, undefined, undefined, {
      onModelCall: (inFlight) => seen.push(inFlight)
    })

    expect(seen).toEqual([true, false])
  })
})
