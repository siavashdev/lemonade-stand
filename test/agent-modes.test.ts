import { describe, expect, it, vi } from 'vitest'
import type { SavedPlan } from '../src/shared/types'
import {
  READ,
  WRITE,
  call,
  calls,
  harness,
  plan,
  say,
  type HarnessOptions,
  type ScriptedReply,
  type Step
} from './helpers/scripted-agent'

// How far the agent goes on its own: the three modes, the saved plan, and messages
// the user sends while it works.

/** A harness whose script can send a message into the running turn. */
function session(options: (send: (content: string, reply: ScriptedReply) => Step) => HarnessOptions) {
  let h!: ReturnType<typeof harness>
  const send = (content: string, reply: ScriptedReply): Step => () => {
    h.influence.push({ id: content, content }, 'step')
    return reply
  }
  h = harness({ tools: [READ, WRITE], readOnly: ['srv__read'], withInfluence: true, ...options(send) })
  return h
}

const read = (path: string): ScriptedReply => call('srv__read', { path })
const write = (path: string): ScriptedReply => call('srv__write', { path })

const saved = (status: SavedPlan['status']): SavedPlan => ({
  status,
  steps: [
    { title: 'file 1', status: 'completed' },
    { title: 'file 2', status: 'pending' }
  ]
})

type Harness = ReturnType<typeof harness>
const shown = (h: Harness): string[] => h.of('assistant_text').map((e) => e.text)
const nudged = (h: Harness): boolean => h.notes().some((n) => n.includes('unfinished steps'))
const written = (h: Harness): unknown[] =>
  h.callTool.mock.calls.filter(([name]) => name === 'srv__write').map(([, args]) => args.path)

describe('a message sent while the agent works', () => {
  it('gets a reply that is shown and saved, even with plan steps open', async () => {
    const h = session((send) => ({
      steps: [
        plan(['read a', 'in-progress'], ['read b', 'pending']),
        send('why a?', read('a')),
        say('Because a comes first.'),
        read('b'),
        plan(['read a', 'completed'], ['read b', 'completed']),
        say('Done.')
      ]
    }))

    await h.run()

    expect(shown(h)).toEqual(['Because a comes first.', 'Done.'])
    expect(JSON.stringify(h.synced())).toContain('Because a comes first.')
    expect(nudged(h)).toBe(true)
  })

  it('gets its reply shown when it comes along with a tool call', async () => {
    const h = session((send) => ({
      steps: [
        send('why a?', read('a')),
        { content: 'Because a comes first.', calls: [{ name: 'srv__read', args: { path: 'b' } }] },
        say('Done.')
      ]
    }))

    await h.run()

    expect(shown(h)).toEqual(['Because a comes first.', 'Done.'])
  })
})

describe('Check in', () => {
  it('replies, holds changes without asking for approval, and pauses', async () => {
    const approve = vi.fn(async () => true)
    const h = session((send) => ({
      approve,
      session: { mode: 'check-in' },
      steps: [write('a'), send('use b instead', read('b')), write('b'), say('I will use b.')]
    }))

    await h.run()

    expect(written(h)).toEqual(['a'])
    expect(approve).toHaveBeenCalledTimes(2)
    expect(shown(h)).toEqual(['I will use b.'])
    expect(h.done()).toMatchObject({ reason: 'paused' })
  })

  it('ends normally when the reply leaves nothing to do', async () => {
    const h = session((send) => ({
      session: { mode: 'check-in' },
      steps: [send('which file?', read('a')), say('The file is a.')]
    }))

    await h.run()

    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('takes the tools away from a model that keeps trying to change things', async () => {
    const h = session((send) => ({
      session: { mode: 'check-in' },
      steps: [send('wait', read('a')), write('x'), write('y'), write('z'), say('Waiting.')]
    }))

    await h.run()

    expect(written(h)).toEqual([])
    expect(h.requests.at(-1)!.tools).toEqual([])
    expect(h.done()).toMatchObject({ reason: 'paused' })
  })
})

describe('Plan first', () => {
  it('looks things up, changes nothing, and saves a plan for approval', async () => {
    const h = session(() => ({
      session: { mode: 'plan', plan: null, approvePlan: async () => null },
      steps: [
        read('a'),
        write('a'),
        call('update_plan', { summary: 'Rewrite a.', steps: [{ title: 'rewrite a', status: 'pending' }] }),
        say('Here is the plan.')
      ]
    }))

    await h.run()

    expect(written(h)).toEqual([])
    expect(h.of('plan_updated').at(-1)).toMatchObject({ status: 'draft', summary: 'Rewrite a.' })
    expect(h.requests[0].tools.map((t) => t.function.name)).toContain('start_plan')
    expect(h.notes().filter((n) => !n.includes('About planning'))).toEqual([])
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('carries out the plan in the same turn once the user approves it', async () => {
    const approvePlan = vi.fn(async () => 'hands-free' as const)
    const h = session(() => ({
      session: { mode: 'plan', plan: saved('draft'), approvePlan },
      steps: [
        call('start_plan'),
        write('file 2'),
        plan(['file 1', 'completed'], ['file 2', 'completed']),
        say('Done.')
      ]
    }))

    await h.run()

    expect(approvePlan).toHaveBeenCalledWith(saved('draft'))
    expect(written(h)).toEqual(['file 2'])
    expect(h.of('plan_updated').map((e) => e.status)).toEqual(['running', 'done'])
  })

  it('changes nothing when the user does not approve', async () => {
    const h = session(() => ({
      session: { mode: 'plan', plan: saved('draft'), approvePlan: async () => null },
      steps: [call('start_plan'), write('file 2'), say('What should change?')]
    }))

    await h.run()

    expect(written(h)).toEqual([])
    expect(h.of('plan_updated')).toEqual([])
  })
})

describe('a saved plan', () => {
  it('stays paused while the model answers something else', async () => {
    const h = session(() => ({
      session: { mode: 'hands-free', plan: saved('paused') },
      // Saving the same steps again is not carrying on.
      steps: [plan(['file 1', 'completed'], ['file 2', 'pending']), say('It is UTC.')]
    }))

    await h.run()

    expect(JSON.stringify(h.requests[0].messages)).toMatch(/This plan is paused[\s\S]*\[ \] file 2/)
    expect(h.of('plan_updated').map((e) => e.status)).toEqual(['paused'])
    expect(nudged(h)).toBe(false)
    expect(shown(h)).toEqual(['It is UTC.'])
    expect(JSON.stringify(h.synced())).not.toContain('file 2\\n')
    expect(h.synced().some((m) => m.role === 'system')).toBe(false)
  })

  it('is pushed to the end once continued, and paused again if it is left unfinished', async () => {
    const h = session(() => ({
      session: { mode: 'check-in', plan: saved('running') },
      steps: [say('One moment.'), say('Still going.'), say('Almost.'), say('I give up.')]
    }))

    await h.run()

    expect(nudged(h)).toBe(true)
    expect(h.of('plan_updated').map((e) => e.status)).toEqual(['paused'])
  })
})

describe('forced planning', () => {
  it('leaves look-ups alone until they go on for a while', async () => {
    const h = session(() => ({
      steps: [
        calls({ name: 'srv__read', args: { path: 'a' } }, { name: 'srv__read', args: { path: 'b' } }),
        read('c'),
        read('d'),
        read('e'),
        plan(['look', 'completed']),
        read('e'),
        say('Found it.')
      ]
    }))

    await h.run()

    // Asked for a plan at the fourth round of look-ups, not before.
    expect(h.requests[3].messages.at(-1)!.role).toBe('tool')
    expect(h.requests[4].messages.at(-1)!.content).toMatch(/have not laid out a plan/)
  })

  it('does not throw away a large file to ask for a plan', async () => {
    const h = session(() => ({
      steps: [
        read('a'),
        call('srv__write', { path: 'page.html', content: 'x'.repeat(5000) }),
        say('Saved.')
      ]
    }))

    await h.run()

    expect(written(h)).toEqual(['page.html'])
  })
})
