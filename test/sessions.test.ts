import { describe, expect, it } from 'vitest'
import type { AgentEvent, ChatMessage, ContextBreakdown, StoredSession } from '../src/shared/types'
import {
  initSessions,
  otherSessions,
  reduceSessions,
  sessionStatus,
  toStoredSession,
  type QueuedInfluence,
  type SessionsAction,
  type SessionsState
} from '../src/renderer/sessions'

const emit = (sessionId: string, event: AgentEvent): SessionsAction => ({
  type: 'event',
  sessionId,
  event
})

const run = (state: SessionsState, ...actions: SessionsAction[]): SessionsState =>
  actions.reduce(reduceSessions, state)

const send = (sessionId: string, text: string): SessionsAction => ({
  type: 'turn_started',
  sessionId,
  message: { role: 'user', content: text },
  entry: { kind: 'user', text }
})

const text = (m: ChatMessage): unknown => m.content

/** Session A runs a task, then the user opens a new session B and starts a task there. */
function twoRunningSessions(): SessionsState {
  return run(
    initSessions('a'),
    send('a', 'task A'),
    { type: 'create', sessionId: 'b' },
    send('b', 'task B')
  )
}

// One of every event a turn can produce, so a new event type can't leak by being
// forgotten here (the reducer's own switch is exhaustive for the same reason).
const everyEvent: AgentEvent[] = [
  { type: 'assistant_text', text: 'hello' },
  { type: 'reasoning_delta', text: 'hmm' },
  { type: 'reasoning', text: 'hmm, done' },
  { type: 'tool_call', server: 's', tool: 't', args: { x: 1 } },
  { type: 'tool_result', server: 's', tool: 't', ok: true, preview: 'ok' },
  { type: 'recipe_used', id: 'r', name: 'Recipe' },
  { type: 'plan_updated', steps: [{ title: 'step', status: 'pending' }] },
  { type: 'napkin_show', napkin: { title: 'n', kind: 'markdown', content: '# hi' } },
  { type: 'napkin_choice_request', id: 'nc', title: 't', prompt: 'p', choices: [{ id: '1', label: 'one' }] },
  {
    type: 'pitcher_proposal_request',
    id: 'pp',
    draft: {
      name: 'daily',
      prompt: 'do it',
      trigger: { type: 'on-open' },
      output: 'chat',
      allowedTools: []
    }
  },
  { type: 'context_usage', breakdown: { usedTokens: 1 } as unknown as ContextBreakdown },
  { type: 'tool_approval_request', id: 'ap', server: 's', tool: 't', args: {} },
  { type: 'step_limit_request', id: 'sl', steps: 20 },
  { type: 'context_warning', estimatedTokens: 9, contextSize: 10, reserve: 1, overflow: false },
  { type: 'history_compacted', messages: [{ role: 'user', content: 'summary' }] },
  { type: 'influence_applied', id: 'nope' },
  { type: 'completion_interrupted' },
  { type: 'agent_retry', attempt: 2, max: 3, reason: 'flaky' },
  { type: 'error', message: 'boom' },
  { type: 'done' },
  { type: 'audio', format: 'wav', base64: '' }
]

describe('session isolation', () => {
  it.each(everyEvent.map((event) => [event.type, event] as const))(
    'a %s event for one session leaves another untouched',
    (_type, event) => {
      const before = twoRunningSessions()

      const after = reduceSessions(before, emit('a', event))

      expect(after.byId.b).toBe(before.byId.b)
      expect(after.activeId).toBe('b')
    }
  )

  it("keeps two interleaved turns' transcripts and histories apart", () => {
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'assistant_text', text: 'A step 1' }),
      emit('b', { type: 'assistant_text', text: 'B step 1' }),
      emit('a', { type: 'tool_call', server: 'fs', tool: 'read', args: {} }),
      emit('a', { type: 'assistant_text', text: 'A final' }),
      emit('a', { type: 'done' }),
      emit('b', { type: 'assistant_text', text: 'B final' }),
      emit('b', { type: 'done' })
    )

    expect(state.byId.a.history.map(text)).toEqual(['task A', 'A step 1', 'A final'])
    expect(state.byId.b.history.map(text)).toEqual(['task B', 'B step 1', 'B final'])
    expect(state.byId.a.entries.some((e) => e.kind === 'tool')).toBe(true)
    expect(state.byId.b.entries.some((e) => e.kind === 'tool')).toBe(false)
    expect(state.byId.a.busy || state.byId.b.busy).toBe(false)
  })

  it("compaction replaces only the owning session's history", () => {
    const before = twoRunningSessions()

    const after = reduceSessions(
      before,
      emit('a', { type: 'history_compacted', messages: [{ role: 'user', content: 'summary of A' }] })
    )

    expect(after.byId.a.history.map(text)).toEqual(['summary of A'])
    expect(after.byId.b.history.map(text)).toEqual(['task B'])
  })

  it("ignores events for sessions that don't exist", () => {
    const state = twoRunningSessions()

    expect(reduceSessions(state, emit('ghost', { type: 'done' }))).toBe(state)
  })

  it('keeps each session composer draft', () => {
    const typed = run(twoRunningSessions(), {
      type: 'update',
      sessionId: 'b',
      update: (s) => ({ ...s, draft: { ...s.draft, input: 'half-typed in B' } })
    })

    const backOnA = reduceSessions(typed, { type: 'activate', sessionId: 'a' })

    expect(backOnA.byId.a.draft.input).toBe('')
    expect(backOnA.byId.b.draft.input).toBe('half-typed in B')
  })

  it('can change every session at once', () => {
    const state = run(twoRunningSessions(), {
      type: 'update_all',
      update: (s) => ({ ...s, draft: { ...s.draft, recipeIds: ['r1'] } })
    })

    expect(state.byId.a.draft.recipeIds).toEqual(['r1'])
    expect(state.byId.b.draft.recipeIds).toEqual(['r1'])
  })
})

describe('background sessions', () => {
  it('flags a session that finishes while another is on screen, until it is opened', () => {
    const finished = reduceSessions(twoRunningSessions(), emit('a', { type: 'done' }))

    expect(sessionStatus(finished.byId.a)).toBe('unseen')
    expect(otherSessions(finished).unseen).toBe(1)

    const opened = reduceSessions(finished, { type: 'activate', sessionId: 'a' })
    expect(sessionStatus(opened.byId.a)).toBe('idle')
    expect(otherSessions(opened).running).toBe(1)
  })

  it('does not flag the session on screen', () => {
    const finished = reduceSessions(twoRunningSessions(), emit('b', { type: 'done' }))

    expect(finished.byId.b.unseen).toBe(false)
  })

  it("parks a background session's prompts in that session", () => {
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'tool_approval_request', id: 'ap1', server: 's', tool: 'write', args: {} }),
      emit('a', { type: 'step_limit_request', id: 'sl1', steps: 20 })
    )

    expect(state.byId.a.approvals.map((p) => p.id)).toEqual(['ap1'])
    expect(state.byId.a.stepLimit?.id).toBe('sl1')
    expect(state.byId.b.approvals).toEqual([])
    expect(state.byId.b.stepLimit).toBeNull()
    expect(sessionStatus(state.byId.a)).toBe('needs-input')
    expect(otherSessions(state)['needs-input']).toBe(1)
  })

  it('clears prompts when the turn ends so a finished session never asks for you', () => {
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'tool_approval_request', id: 'ap1', server: 's', tool: 't', args: {} }),
      emit('a', { type: 'napkin_choice_request', id: 'nc1', title: 't', prompt: 'p', choices: [] }),
      emit('a', { type: 'done' })
    )

    expect(state.byId.a.approvals).toEqual([])
    expect(state.byId.a.napkinChoice).toBeNull()
    expect(sessionStatus(state.byId.a)).toBe('unseen')
  })

  it('answers the approvals and step limits of every session when permissions open up', () => {
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'tool_approval_request', id: 'ap1', server: 's', tool: 't', args: {} }),
      emit('b', { type: 'step_limit_request', id: 'sl1', steps: 5 }),
      { type: 'prompts_answered' }
    )

    expect(state.byId.a.approvals).toEqual([])
    expect(state.byId.b.stepLimit).toBeNull()
    expect(state.byId.a.busy && state.byId.b.busy).toBe(true)
  })
})

describe('influence', () => {
  const item: QueuedInfluence = {
    id: 'i1',
    text: 'actually use Postgres',
    content: 'actually use Postgres',
    mode: 'step'
  }

  it("moves an applied influence from its own session's queue into its transcript", () => {
    const queued = run(twoRunningSessions(), { type: 'influence_queued', sessionId: 'a', item })
    expect(queued.byId.a.queued).toHaveLength(1)

    const applied = reduceSessions(queued, emit('a', { type: 'influence_applied', id: 'i1' }))

    expect(applied.byId.a.queued).toEqual([])
    expect(applied.byId.a.entries.at(-1)).toEqual({
      kind: 'user',
      text: 'actually use Postgres',
      attachments: undefined
    })
    expect(applied.byId.a.collected.map(text)).toEqual(['actually use Postgres'])
    expect(applied.byId.b).toBe(queued.byId.b)
  })

  it("hands an unapplied influence back to its own session's composer when the turn ends", () => {
    const state = run(
      twoRunningSessions(),
      { type: 'influence_queued', sessionId: 'a', item },
      emit('a', { type: 'done' })
    )

    expect(state.byId.a.queued).toEqual([])
    expect(state.byId.a.draft.input).toBe('actually use Postgres')
    expect(state.byId.b.draft.input).toBe('')
  })

  it('hands a message queued for after the agent is done back if the turn ends first', () => {
    const state = run(
      twoRunningSessions(),
      { type: 'influence_queued', sessionId: 'a', item: { ...item, mode: 'followup' } },
      emit('a', { type: 'done' })
    )

    expect(state.byId.a.queued).toEqual([])
    expect(state.byId.a.draft.input).toBe('actually use Postgres')
  })

  it('restores only the rejected influence', () => {
    const second: QueuedInfluence = { ...item, id: 'i2', text: 'and add tests', content: 'and add tests' }
    const state = run(
      twoRunningSessions(),
      { type: 'influence_queued', sessionId: 'a', item },
      { type: 'influence_queued', sessionId: 'a', item: second },
      { type: 'influence_restored', sessionId: 'a', ids: ['i2'] }
    )

    expect(state.byId.a.queued.map((q) => q.id)).toEqual(['i1'])
    expect(state.byId.a.draft.input).toBe('and add tests')
  })
})

describe('turn lifecycle', () => {
  it('starting a turn adds the message, clears the draft and the previous plan', () => {
    const typed = run(
      initSessions('a'),
      { type: 'update', sessionId: 'a', update: (s) => ({ ...s, plan: [{ title: 'old', status: 'completed' }] }) },
      { type: 'update', sessionId: 'a', update: (s) => ({ ...s, draft: { ...s.draft, input: 'go' } }) }
    )

    const started = reduceSessions(typed, send('a', 'go'))

    expect(started.byId.a.busy).toBe(true)
    expect(started.byId.a.plan).toBeNull()
    expect(started.byId.a.draft.input).toBe('')
    expect(started.byId.a.history.map(text)).toEqual(['go'])
  })

  it('a failed send ends the turn without adding unfinished replies to the history', () => {
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'assistant_text', text: 'partial' }),
      { type: 'turn_failed', sessionId: 'a', message: 'IPC failed' }
    )

    expect(state.byId.a.busy).toBe(false)
    expect(state.byId.a.history.map(text)).toEqual(['task A'])
    expect(state.byId.a.entries.at(-1)).toEqual({ kind: 'error', text: 'IPC failed' })
    expect(state.byId.b.busy).toBe(true)
  })

  it('settles a reasoning block left streaming when the turn ends', () => {
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'reasoning_delta', text: 'thinking' }),
      emit('a', { type: 'done' })
    )

    expect(state.byId.a.entries.at(-1)).toEqual({ kind: 'reasoning', text: 'thinking' })
  })
})

describe('switching sessions', () => {
  it('creating or opening a session does not stop or reset the others', () => {
    const state = twoRunningSessions()
    const stored: StoredSession = {
      id: 'c',
      title: 'Saved chat',
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      history: [{ role: 'user', content: 'old' }],
      entries: [{ kind: 'user', text: 'old' }]
    }

    const opened = reduceSessions(state, { type: 'open', session: stored })

    expect(opened.activeId).toBe('c')
    expect(opened.byId.a).toBe(state.byId.a)
    expect(opened.byId.b).toBe(state.byId.b)
    expect(opened.byId.c.busy).toBe(false)
  })

  it('reopening a session that is live keeps its live state, not the saved copy', () => {
    const state = twoRunningSessions()
    const stale: StoredSession = {
      id: 'a',
      title: 'stale',
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
      history: [],
      entries: []
    }

    const reopened = reduceSessions(state, { type: 'open', session: stale })

    expect(reopened.activeId).toBe('a')
    expect(reopened.byId.a.busy).toBe(true)
    expect(reopened.byId.a.history.map(text)).toEqual(['task A'])
  })

  it('removing the session on screen starts a fresh one; removing another keeps the view', () => {
    const state = twoRunningSessions()

    const droppedBackground = reduceSessions(state, { type: 'remove', sessionId: 'a', fallbackId: 'z' })
    expect(droppedBackground.activeId).toBe('b')
    expect(droppedBackground.byId.a).toBeUndefined()

    const droppedActive = reduceSessions(state, { type: 'remove', sessionId: 'b', fallbackId: 'z' })
    expect(droppedActive.activeId).toBe('z')
    expect(droppedActive.byId.z.entries).toEqual([])
    expect(droppedActive.byId.a).toBe(state.byId.a)
  })

  it('a suggested title never overwrites an existing one', () => {
    const titled = reduceSessions(initSessions('a'), { type: 'title', sessionId: 'a', title: 'First' })

    expect(reduceSessions(titled, { type: 'title', sessionId: 'a', title: 'Second' }).byId.a.title).toBe('First')
  })
})

describe('saving', () => {
  it('bumps the revision only when saved content changes', () => {
    const base = twoRunningSessions()
    const revision = base.byId.a.revision

    const unsaved = run(
      base,
      emit('a', { type: 'plan_updated', steps: [] }),
      emit('a', { type: 'context_usage', breakdown: {} as ContextBreakdown }),
      { type: 'activate', sessionId: 'a' }
    )
    expect(unsaved.byId.a.revision).toBe(revision)

    const saved = reduceSessions(unsaved, emit('a', { type: 'assistant_text', text: 'hi' }))
    expect(saved.byId.a.revision).toBeGreaterThan(revision)
  })

  it('titles a saved session from its first message when the model has not suggested one', () => {
    const started = reduceSessions(initSessions('a'), send('a', 'x'.repeat(100)))

    expect(toStoredSession(started.byId.a).title).toBe('x'.repeat(60))
    expect(toStoredSession({ ...started.byId.a, title: 'Chosen' }).title).toBe('Chosen')
  })

  it('never saves a reasoning block as still streaming', () => {
    const state = reduceSessions(twoRunningSessions(), emit('a', { type: 'reasoning_delta', text: 'hm' }))

    expect(toStoredSession(state.byId.a).entries.at(-1)).toEqual({ kind: 'reasoning', text: 'hm' })
  })
})
