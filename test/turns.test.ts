import { describe, expect, it } from 'vitest'
import { PromptBroker, TurnRegistry } from '../src/main/agent/turns'

describe('TurnRegistry', () => {
  it('cancels only the session it is asked to', () => {
    const turns = new TurnRegistry()
    const a = turns.begin('a').turn
    const b = turns.begin('b').turn

    expect(turns.cancel('a')).toBe(true)

    expect(a.abort.signal.aborted).toBe(true)
    expect(b.abort.signal.aborted).toBe(false)
    expect(turns.cancel('missing')).toBe(false)
  })

  it('starting a turn never disturbs another session', () => {
    const turns = new TurnRegistry()
    const a = turns.begin('a', 'allow-all').turn

    const started = turns.begin('b')

    expect(started.replaced).toBe(false)
    expect(started.turn.permissionMode).toBe('manual')
    expect(a.permissionMode).toBe('allow-all')
    expect(a.abort.signal.aborted).toBe(false)
    expect(turns.active).toBe(2)
  })

  it('replaces a stale turn of the same session and aborts it', () => {
    const turns = new TurnRegistry()
    const stale = turns.begin('a').turn

    const next = turns.begin('a')

    expect(next.replaced).toBe(true)
    expect(stale.abort.signal.aborted).toBe(true)
    expect(next.turn.abort.signal.aborted).toBe(false)
    expect(turns.get('a')).toBe(next.turn)
  })

  it("ending a replaced turn leaves its successor registered", () => {
    const turns = new TurnRegistry()
    const stale = turns.begin('a').turn
    const next = turns.begin('a').turn

    turns.end(stale)

    expect(turns.get('a')).toBe(next)
    turns.end(next)
    expect(turns.active).toBe(0)
  })

  it('gives every session its own influence channel', () => {
    const turns = new TurnRegistry()
    const a = turns.begin('a').turn
    const b = turns.begin('b').turn

    a.influence.push({ id: 'x', content: 'change course' }, false)

    expect(a.influence.hasPending()).toBe(true)
    expect(b.influence.hasPending()).toBe(false)
  })

  it('cancelAll aborts every turn', () => {
    const turns = new TurnRegistry()
    const a = turns.begin('a').turn
    const b = turns.begin('b').turn

    expect(turns.cancelAll()).toBe(2)

    expect(a.abort.signal.aborted && b.abort.signal.aborted).toBe(true)
  })
})

describe('PromptBroker', () => {
  it('delivers an answer to the waiting prompt once', async () => {
    const broker = new PromptBroker<string>('declined')
    const pending = broker.ask('p1', 'a')

    expect(broker.answer('p1', 'yes')).toBe(true)
    expect(broker.answer('p1', 'again')).toBe(false)

    await expect(pending).resolves.toBe('yes')
    expect(broker.size).toBe(0)
  })

  it("declines only the cancelled session's prompts", async () => {
    const broker = new PromptBroker<boolean>(false)
    const fromA = broker.ask('p1', 'a')
    const fromB = broker.ask('p2', 'b')

    expect(broker.cancel('a')).toBe(1)

    await expect(fromA).resolves.toBe(false)
    expect(broker.size).toBe(1)
    expect(broker.answer('p2', true)).toBe(true)
    await expect(fromB).resolves.toBe(true)
  })

  it("auto-answers only the chosen session's open prompts", async () => {
    const broker = new PromptBroker<string>('deny')
    const fromA = broker.ask('p1', 'a')
    const fromB = broker.ask('p2', 'b')

    expect(broker.answerSession('a', 'approve')).toBe(1)

    await expect(fromA).resolves.toBe('approve')
    expect(broker.answer('p2', 'deny')).toBe(true)
    await expect(fromB).resolves.toBe('deny')
  })

  it('cancelAll declines every session', async () => {
    const broker = new PromptBroker<string>('')
    const prompts = [broker.ask('p1', 'a'), broker.ask('p2', 'b')]

    expect(broker.cancelAll()).toBe(2)

    await expect(Promise.all(prompts)).resolves.toEqual(['', ''])
  })
})
