import { describe, expect, it } from 'vitest'
import type {
  AgentEvent,
  ChatMessage,
  ContextBreakdown,
  PlanStep,
  StoredSession
} from '../src/shared/types'
import { endNotice } from '../src/shared/end-reasons'
import { renderPlanPin } from '../src/shared/plan-pin'
import {
  initSessions,
  otherSessions,
  reduceSessions,
  sessionTitle,
  sessionStatus,
  toStoredSession,
  type QueuedInfluence,
  type SessionsAction,
  type SessionsState
} from '../src/shared/sessions'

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
  { type: 'assistant_text_delta', text: 'hel' },
  { type: 'assistant_text_reset' },
  { type: 'reasoning_delta', text: 'hmm' },
  { type: 'reasoning', text: 'hmm, done' },
  { type: 'tool_call', server: 's', tool: 't', args: { x: 1 } },
  { type: 'tool_result', server: 's', tool: 't', ok: true, preview: 'ok' },
  { type: 'plan_updated', steps: [{ title: 'step', status: 'pending' }] },
  { type: 'plan_approval_request', id: 'pa', plan: { steps: [{ title: 'step', status: 'pending' }], status: 'draft' } },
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
  { type: 'permission_prompts_answered' },
  { type: 'context_warning', estimatedTokens: 9, contextSize: 10, reserve: 1, overflow: false },
  { type: 'history_compacted', messages: [{ role: 'user', content: 'summary' }] },
  { type: 'history_sync', messages: [{ role: 'user', content: 'synced' }] },
  { type: 'influence_applied', id: 'nope' },
  { type: 'completion_interrupted' },
  { type: 'agent_retry', attempt: 2, max: 3, reason: 'flaky' },
  { type: 'agent_notice', text: 'heads up' },
  { type: 'error', message: 'boom' },
  { type: 'done' },
  { type: 'audio', format: 'wav', base64: '' }
]

describe('session isolation', () => {
  it('updates the matching tool card in place even when another transcript entry arrives first', () => {
    const output = `${'x'.repeat(500)} end`
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'tool_call', server: 'fs', tool: 'read', args: { path: 'a' }, callId: 'read-a' }),
      emit('a', { type: 'assistant_text', text: 'Read completed' }),
      emit('a', {
        type: 'tool_result', server: 'fs', tool: 'read', callId: 'read-a', ok: true,
        preview: 'short preview', output, durationMs: 125
      })
    )
    expect(state.byId.a.entries.slice(-2)).toEqual([
      expect.objectContaining({ kind: 'tool', input: '{\n  "path": "a"\n}', detail: output, ok: true, durationMs: 125 }),
      { kind: 'assistant', text: 'Read completed' }
    ])
  })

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

describe('composer message recall', () => {
  const older = { type: 'recall_message', sessionId: 'a', direction: 'older' } as const
  const newer = { ...older, direction: 'newer' } as const

  it('walks only text messages, stops at the oldest, and clears after the newest', () => {
    const state = run(
      initSessions('a'),
      send('a', 'first prompt'),
      emit('a', { type: 'assistant_text', text: 'reply' }),
      emit('a', { type: 'done' }),
      send('a', 'latest prompt\nwith a second line'),
      emit('a', { type: 'done' }),
      send('a', ''),
      emit('a', { type: 'done' })
    )
    expect(reduceSessions(state, newer)).toBe(state)

    const latest = reduceSessions(state, older)
    expect(latest.byId.a.draft.input).toBe('latest prompt\nwith a second line')
    const first = reduceSessions(latest, older)
    expect(first.byId.a.draft.input).toBe('first prompt')
    expect(reduceSessions(first, older)).toBe(first)
    const forward = reduceSessions(first, newer)
    expect(forward.byId.a.draft.input).toBe(latest.byId.a.draft.input)
    expect(reduceSessions(forward, newer).byId.a.draft.input).toBe('')
  })

  it('keeps recall in its own chat and resets it when a message is sent', () => {
    const state = run(twoRunningSessions(), emit('a', { type: 'done' }), emit('b', { type: 'done' }))
    const recalled = run(state, { type: 'activate', sessionId: 'a' }, older)
    expect(recalled.byId.a.draft.input).toBe('task A')
    expect(recalled.byId.b.draft.input).toBe('')
    const backOnA = run(recalled, { type: 'activate', sessionId: 'b' }, { type: 'activate', sessionId: 'a' })
    expect(reduceSessions(backOnA, newer).byId.a.draft.input).toBe('')

    const running = reduceSessions(backOnA, send('a', 'new prompt'))
    expect(reduceSessions(running, older)).toBe(running)
    const done = reduceSessions(running, emit('a', { type: 'done' }))
    expect(reduceSessions(done, older).byId.a.draft.input).toBe('new prompt')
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

  it("clears only that chat's ordinary approval and step-limit prompts when permissions open up", () => {
    const approval = { type: 'tool_approval_request', id: 'ap1', server: 's', tool: 't', args: {} } as const
    const limit = { type: 'step_limit_request', id: 'sl1', steps: 5 } as const
    const state = run(
      twoRunningSessions(),
      emit('a', approval),
      emit('a', limit),
      emit('a', { ...approval, id: 'secret', explicit: true }),
      emit('b', { ...approval, id: 'ap2' }),
      emit('b', { ...limit, id: 'sl2' })
    )
    const answered = reduceSessions(state, emit('a', { type: 'permission_prompts_answered' }))

    expect(answered.byId.a.approvals.map((p) => p.id)).toEqual(['secret'])
    expect(answered.byId.a.stepLimit).toBeNull()
    expect(answered.byId.b).toBe(state.byId.b)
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
  it('stores statistics on the latest completed reply of that turn only', () => {
    const stats = {
      durationMs: 1200, steps: 1, toolCalls: 2, modelRetries: 3, toolFailures: 0, compactions: 0,
      receipt: { files: ['/work/report.docx'], pages: ['https://example.com/'], failures: [] }
    }
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'assistant_text', text: 'Completed.' }),
      emit('a', { type: 'done', stats }),
      send('a', 'another turn'),
      emit('a', { type: 'done', stats: { ...stats, durationMs: 50 } })
    )
    expect(toStoredSession(state.byId.a).entries).toContainEqual({ kind: 'assistant', text: 'Completed.', stats })
  })
  it('starting a turn adds the message, clears the draft and the previous plan', () => {
    const typed = run(
      initSessions('a'),
      { type: 'update', sessionId: 'a', update: (s) => ({ ...s, plan: { steps: [{ title: 'old', status: 'completed' }], status: 'done' } }) },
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

  it('streams transient answer chunks, replaces them on completion, and drops them on retry or failure', () => {
    const streamed = run(
      twoRunningSessions(),
      emit('a', { type: 'assistant_text_delta', text: '**hel' }),
      emit('a', { type: 'assistant_text_delta', text: 'lo**' })
    )
    expect(streamed.byId.a.entries.at(-1)).toEqual({
      kind: 'assistant',
      text: '**hello**',
      streaming: true
    })
    expect(streamed.byId.a.collected).toEqual([])

    const retried = run(
      streamed,
      emit('a', { type: 'assistant_text_reset' }),
      emit('a', { type: 'assistant_text_delta', text: 'final' }),
      emit('a', { type: 'assistant_text', text: 'final' })
    )
    expect(retried.byId.a.entries.slice(-1)).toEqual([{ kind: 'assistant', text: 'final' }])
    expect(retried.byId.a.collected.map(text)).toEqual(['final'])

    const failed = run(
      twoRunningSessions(),
      emit('a', { type: 'assistant_text_delta', text: 'unfinished' }),
      { type: 'turn_failed', sessionId: 'a', message: 'IPC failed' }
    )
    expect(failed.byId.a.entries.some((entry) => entry.kind === 'assistant')).toBe(false)
  })

  it('does not save a partial streamed answer while a model call is still running', () => {
    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'assistant_text_delta', text: 'partial' })
    )
    expect(state.byId.a.entries.at(-1)).toMatchObject({ kind: 'assistant', streaming: true })
    expect(toStoredSession(state.byId.a).entries.some((entry) => entry.kind === 'assistant')).toBe(false)
  })

  it('keeps file previews and undo actions transient to the running app session', () => {
    const state = run(
      twoRunningSessions(),
      emit('a', {
        type: 'tool_approval_request',
        id: 'approval-1',
        server: 'filesystem',
        tool: 'write_file',
        args: { path: '/tmp/a', content: 'new' },
        filePreview: { id: 'preview-1', path: '/tmp/a', diff: '+new' }
      }),
      emit('a', {
        type: 'tool_result',
        server: 'filesystem',
        tool: 'write_file',
        ok: true,
        preview: 'Wrote file',
        fileChange: { path: '/tmp/a', diff: '+new', undoToken: 'undo-1' }
      })
    )

    expect(state.byId.a.approvals[0].filePreview?.diff).toBe('+new')
    expect(state.byId.a.entries.at(-1)).toMatchObject({ kind: 'tool', undoToken: 'undo-1' })
    expect(toStoredSession(state.byId.a).entries.at(-1)).not.toHaveProperty('undoToken')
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

describe('how a turn ends', () => {
  const toolTurn: ChatMessage[] = [
    { role: 'user', content: 'task A' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1' }] },
    { role: 'tool', content: 'file contents', tool_call_id: 'c1' },
    { role: 'assistant', content: 'A final' }
  ]

  it('adopts the synced history instead of the messages collected so far, and never adds them twice', () => {
    const synced = run(
      twoRunningSessions(),
      emit('a', { type: 'assistant_text', text: 'A final' }),
      emit('a', { type: 'history_sync', messages: toolTurn })
    )

    expect(synced.byId.a.history).toEqual(toolTurn)
    expect(synced.byId.a.collected).toEqual([])
    expect(synced.byId.a.busy).toBe(true)

    const done = reduceSessions(synced, emit('a', { type: 'done', reason: 'final' }))

    expect(done.byId.a.history).toEqual(toolTurn)
    expect(done.byId.a.entries.filter((e) => e.kind === 'assistant')).toHaveLength(1)
  })

  it('ignores an empty reply: no entry in the transcript and nothing kept for the history', () => {
    const before = twoRunningSessions()

    const after = run(
      before,
      emit('a', { type: 'assistant_text', text: '' }),
      emit('a', { type: 'assistant_text', text: '  \n ' })
    )

    expect(after.byId.a.entries).toEqual(before.byId.a.entries)
    expect(after.byId.a.collected).toEqual(before.byId.a.collected)
  })

  it('shows what the agent reports as a warning in the transcript', () => {
    const state = reduceSessions(
      twoRunningSessions(),
      emit('a', { type: 'agent_notice', text: 'Raised the reply limit for this turn.' })
    )

    expect(state.byId.a.entries.at(-1)).toEqual({
      kind: 'warning',
      text: 'Raised the reply limit for this turn.'
    })
    expect(state.byId.a.busy).toBe(true)
  })

  it('keeps one reasoning block when the reply streams below it', () => {
    const streaming = run(
      twoRunningSessions(),
      emit('a', { type: 'reasoning_delta', text: 'think' }),
      emit('a', { type: 'assistant_text_delta', text: 'Hel' }),
      emit('a', { type: 'reasoning_delta', text: 'ing' }),
      emit('a', { type: 'assistant_text_delta', text: 'lo' })
    )

    expect(streaming.byId.a.entries.slice(1)).toEqual([
      { kind: 'reasoning', text: 'thinking', streaming: true },
      { kind: 'assistant', text: 'Hello', streaming: true }
    ])

    const settled = run(
      streaming,
      emit('a', { type: 'reasoning', text: 'thinking' }),
      emit('a', { type: 'assistant_text', text: 'Hello' })
    )

    expect(settled.byId.a.entries.slice(1)).toEqual([
      { kind: 'reasoning', text: 'thinking' },
      { kind: 'assistant', text: 'Hello' }
    ])
  })

  it('explains an early end as the last line of the turn and remembers why it ended', () => {
    const notice = endNotice('step_limit')
    expect(notice).toBeTruthy()

    const state = run(
      twoRunningSessions(),
      emit('a', { type: 'reasoning_delta', text: 'thinking' }),
      emit('a', { type: 'done', reason: 'step_limit' })
    )

    expect(state.byId.a.endReason).toBe('step_limit')
    expect(state.byId.a.busy).toBe(false)
    expect(state.byId.a.entries.slice(-2)).toEqual([
      { kind: 'reasoning', text: 'thinking' },
      { kind: 'warning', text: notice }
    ])
  })

  it.each(['final', 'aborted', 'error'] as const)('a %s end adds no notice', (reason) => {
    const before = twoRunningSessions()

    const after = reduceSessions(before, emit('a', { type: 'done', reason }))

    expect(after.byId.a.entries).toEqual(before.byId.a.entries)
    expect(after.byId.a.endReason).toBe(reason)
  })

  it('does not explain an end twice when the turn already finished on an error that says why', () => {
    const before = twoRunningSessions()
    const message = 'The model returned an empty reply even after being asked again, so the turn was stopped.'

    const after = run(
      before,
      emit('a', { type: 'error', message }),
      emit('a', { type: 'done', reason: 'empty_reply' })
    )

    expect(after.byId.a.entries).toEqual([...before.byId.a.entries, { kind: 'error', text: message }])
    expect(after.byId.a.endReason).toBe('empty_reply')
  })

  it('has no end reason when the turn reports none', () => {
    const after = reduceSessions(twoRunningSessions(), emit('a', { type: 'done' }))

    expect(after.byId.a.endReason).toBeNull()
  })

  describe('continuing', () => {
    const endedWith = (steps: PlanStep[]): SessionsState =>
      run(
        initSessions('a'),
        send('a', 'task'),
        emit('a', { type: 'plan_updated', steps, status: 'running' }),
        emit('a', { type: 'done', reason: 'step_limit' })
      )

    it('forgets why the last turn ended once a new one starts', () => {
      const ended = endedWith([])
      expect(ended.byId.a.endReason).toBe('step_limit')

      const continued = reduceSessions(ended, send('a', 'Continue where you left off.'))

      expect(continued.byId.a.endReason).toBeNull()
      expect(continued.byId.a.busy).toBe(true)
    })

    it('keeps the plan the last turn left unfinished, as paused', () => {
      const plan: PlanStep[] = [
        { title: 'Read the files', status: 'completed' },
        { title: 'Write the report', status: 'in-progress' },
        { title: 'Check it', status: 'pending' }
      ]

      const continued = reduceSessions(endedWith(plan), send('a', 'go on'))

      expect(continued.byId.a.plan).toEqual({ steps: plan, status: 'paused' })
    })

    it('starts with no plan when the last one was finished', () => {
      const continued = reduceSessions(
        endedWith([
          { title: 'Read the files', status: 'completed' },
          { title: 'Write the report', status: 'completed' }
        ]),
        send('a', 'one more thing')
      )

      expect(continued.byId.a.plan).toBeNull()
    })
  })
})

describe('a reopened chat', () => {
  const steps: PlanStep[] = [{ title: 'Write the report', status: 'pending' }]
  const stored = (extra: Partial<StoredSession>): StoredSession => ({
    id: 'c',
    title: 'Saved chat',
    createdAt: 1,
    updatedAt: 1,
    messageCount: 1,
    history: [{ role: 'system', content: renderPlanPin(steps) }],
    entries: [],
    ...extra
  })
  const open = (session: StoredSession) =>
    reduceSessions(initSessions('a'), { type: 'open', session }).byId.c

  it('comes back with its mode and plan, a running plan paused', () => {
    const saved = toStoredSession(open(stored({ mode: 'plan', plan: { steps, status: 'running' } })))

    expect(saved).toMatchObject({ mode: 'plan', plan: { steps, status: 'paused' } })
  })

  it('keeps marking a Pitcher run when it is saved again', () => {
    expect(toStoredSession(open(stored({ pourStatus: 'error' })))).toHaveProperty('pourStatus', 'error')
    expect(toStoredSession(open(stored({})))).not.toHaveProperty('pourStatus')
  })

  it('reads the plan an older version pinned, but not one that was discarded', () => {
    expect(open(stored({}))).toMatchObject({ mode: 'check-in', plan: { steps, status: 'paused' } })
    expect(open(stored({ plan: null })).plan).toBeNull()
  })
})

describe('switching sessions', () => {
  it('starts fresh in Manual without changing the existing chat or persisting its mode', () => {
    const state = run(
      initSessions('a'),
      { type: 'update', sessionId: 'a', update: (s) => ({ ...s, permissionMode: 'allow-all' }) },
      { type: 'create', sessionId: 'b' }
    )
    expect(state.byId.b.permissionMode).toBe('manual')

    const saved = toStoredSession(state.byId.a)
    const switched = reduceSessions(state, { type: 'open', session: saved })
    expect(switched.byId[switched.activeId].permissionMode).toBe('allow-all')
    expect(saved).not.toHaveProperty('permissionMode')

    const restarted = initSessions('c')
    expect(restarted.byId.c.permissionMode).toBe('manual')
    expect(reduceSessions(restarted, { type: 'open', session: saved }).byId.a.permissionMode).toBe('manual')
  })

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

    expect(sessionTitle(started.byId.a)).toBe('x'.repeat(60))
    expect(toStoredSession(started.byId.a).title).toBe('x'.repeat(60))
    const titled = { ...started.byId.a, title: 'Chosen' }
    expect(sessionTitle(titled)).toBe('Chosen')
    expect(toStoredSession(titled).title).toBe('Chosen')
  })

  it('never saves a reasoning block as still streaming', () => {
    const state = reduceSessions(twoRunningSessions(), emit('a', { type: 'reasoning_delta', text: 'hm' }))

    expect(toStoredSession(state.byId.a).entries.at(-1)).toEqual({ kind: 'reasoning', text: 'hm' })
  })

  it('counts only the user and assistant messages, not tool results or pinned notes', () => {
    const state = reduceSessions(
      twoRunningSessions(),
      emit('a', {
        type: 'history_sync',
        messages: [
          { role: 'user', content: 'task A' },
          { role: 'assistant', content: '', tool_calls: [{ id: 'c1' }] },
          { role: 'tool', content: 'file contents', tool_call_id: 'c1' },
          { role: 'system', content: renderPlanPin([{ title: 'step', status: 'pending' }]) },
          { role: 'assistant', content: 'A final' }
        ]
      })
    )

    expect(state.byId.a.history).toHaveLength(5)
    expect(toStoredSession(state.byId.a).messageCount).toBe(3)
  })
})
