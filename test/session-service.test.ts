import { describe, expect, it, vi } from 'vitest'
import type { AgentEvent, ChatMessage, ContextBreakdown, PermissionMode, StoredSession, TurnOptions } from '../src/shared/types'
import type { SessionBroadcast } from '../src/shared/session-protocol'
import { buildSessionTurn } from '../src/shared/session-protocol'
import { SessionService, type SessionDependencies } from '../src/main/sessions/service'
import { actionForClient, initSessions, reduceSessions } from '../src/shared/sessions'

function harness(initialPermissionModeLock?: PermissionMode) {
  const stored = new Map<string, StoredSession>()
  const history: SessionDependencies['history'] = {
    list: () => [...stored.values()].map(({ id, title, createdAt, updatedAt, messageCount }) => ({ id, title, createdAt, updatedAt, messageCount })),
    read: (id) => stored.get(id) ?? null,
    write: (session) => {
      stored.set(session.id, session)
      return history.list()
    },
    delete: (id) => { stored.delete(id); return history.list() },
    rename: (id, title) => {
      const s = stored.get(id)
      if (s) stored.set(id, { ...s, title })
      return history.list()
    },
    clear: () => { stored.clear(); return [] }
  }
  const running = new Map<string, { emit: (event: AgentEvent) => void; messages: ChatMessage[]; options: TurnOptions; origin: string; checkpoint: (history: ChatMessage[]) => void }>()
  const deps = {
    history,
    model: () => 'test-model',
    roots: () => ['/work'],
    recipes: () => [{ id: 'r', name: 'Recipe', body: 'do it', description: '', enabled: true }],
    suggestTitle: vi.fn(async () => 'A title'),
    compact: vi.fn(async (history: ChatMessage[]) => history.length ? [{ role: 'user', content: 'summary' } as ChatMessage] : null),
    breakdown: vi.fn(async () => ({ usedTokens: 1 } as ContextBreakdown)),
    run: vi.fn(async (id: string, messages: ChatMessage[], options: TurnOptions, emit: (event: AgentEvent) => void, origin: string, checkpoint: (history: ChatMessage[]) => void) => {
      running.set(id, { emit, messages, options, origin, checkpoint })
    }),
    influence: vi.fn(() => true),
    cancel: vi.fn(() => true),
    permission: vi.fn(),
    answer: vi.fn(() => true),
    log: vi.fn()
  } satisfies SessionDependencies
  const service = new SessionService(deps, initialPermissionModeLock)
  const updates: SessionBroadcast[] = []
  service.subscribe((update) => updates.push(update))
  service.connect('desktop', 'a')
  return { service, deps, stored, running, updates }
}

const send = (service: SessionService, client = 'desktop', sessionId = 'a') =>
  service.command(client, { type: 'send', sessionId, input: { text: 'hello', recipeIds: ['r'] } })

describe('main-process session service', () => {
  it('restores the last tool checkpoint after restart and clears the interruption after a successful turn', async () => {
    const { service, deps, stored, running } = harness()
    await send(service)
    running.get('a')!.emit({ type: 'done', reason: 'final' })
    await service.command('desktop', { type: 'send', sessionId: 'a', input: { text: 'second turn' } })
    const current = running.get('a')!
    expect(stored.get('a')).toMatchObject({ interrupted: true, history: current.messages })
    current.emit({ type: 'tool_result', server: 'fs', tool: 'write_file', ok: true, preview: 'written',
      fileChange: { path: '/work/note.txt', diff: '+note', undoToken: 'transient' } })
    const checkpoint: ChatMessage[] = [...current.messages,
      { role: 'assistant', content: '', tool_calls: [{ id: 'written' }] },
      { role: 'tool', tool_call_id: 'written', content: 'written' }]
    current.checkpoint(checkpoint)
    await service.command('desktop', { type: 'rename', sessionId: 'a', title: 'Work' })
    expect(stored.get('a')?.history).toEqual(checkpoint)
    expect(stored.get('a')?.entries.at(-1)).toMatchObject({ filePath: '/work/note.txt', fileDiff: '+note' })
    expect(stored.get('a')?.entries.at(-1)).not.toHaveProperty('undoToken')

    const restarted = new SessionService(deps)
    restarted.connect('desktop', 'blank')
    await restarted.command('desktop', { type: 'open', sessionId: 'a' })
    const reopened = restarted.snapshot('desktop').sessions.find((session) => session.id === 'a')
    expect(reopened).toMatchObject({ busy: false, endReason: 'interrupted', history: checkpoint })
    expect(reopened?.entries.at(-1)).toMatchObject({ kind: 'warning', text: expect.stringContaining('in-flight tool') })
    await send(restarted)
    running.get('a')!.emit({ type: 'done', reason: 'final' })
    expect(stored.get('a')).not.toHaveProperty('interrupted')
  })

  it('branches and replays messages without changing the original or inheriting its grants', async () => {
    const { service, deps, stored, running } = harness()
    await service.command('desktop', { type: 'patch', sessionId: 'a', patch: { permissionMode: 'allow-all' } })
    await send(service)
    running.get('a')!.emit({ type: 'tool_result', server: 'fs', tool: 'read_file', ok: true, preview: 'read' })
    running.get('a')!.emit({ type: 'assistant_text', text: 'First answer' })
    running.get('a')!.emit({ type: 'done', reason: 'final' })
    await service.command('desktop', { type: 'send', sessionId: 'a', input: { text: 'Later question' } })
    running.get('a')!.emit({ type: 'done', reason: 'final' })
    const original = stored.get('a')
    const fork = (newId: string, index: number, action: 'branch' | 'edit' | 'regenerate', text?: string) =>
      service.command('desktop', { type: 'fork', sessionId: 'a', newId, index, action, text })
    expect(await fork('branch', 2, 'branch')).toEqual({ ok: true })
    expect(stored.get('branch')?.entries.map((entry) => 'text' in entry ? entry.text : '')).toEqual(['hello', 'First answer'])
    expect(stored.get('branch')?.branchPoint).toBe(1)
    expect(running.has('branch')).toBe(false)
    expect(await fork('retry', 2, 'regenerate')).toEqual({ ok: true })
    expect(running.get('retry')?.messages).toEqual([{ role: 'user', content: expect.stringContaining('### Recipe: Recipe') }])
    expect(running.get('retry')?.options.permissionMode).toBe('manual')
    expect(await fork('edit', 0, 'edit', 'changed')).toEqual({ ok: true })
    expect(running.get('edit')?.messages).toEqual([{ role: 'user', content: expect.stringMatching(/^changed/) }])
    expect(service.snapshot('desktop').sessions.filter((session) => session.branchPoint !== undefined).map((session) => session.id))
      .toEqual(['branch'])
    expect(stored.get('a')).toBe(original)

    const restarted = new SessionService(deps)
    restarted.connect('desktop', 'blank')
    await restarted.command('desktop', { type: 'open', sessionId: 'branch' })
    expect(restarted.snapshot('desktop').sessions.find((session) => session.id === 'branch')?.branchPoint).toBe(1)
  })

  it('persists pins for both open and unopened conversations and keeps them after rename', async () => {
    const { service, stored, running } = harness()
    await send(service)
    running.get('a')!.emit({ type: 'done', reason: 'final' })
    stored.set('past', { ...stored.get('a')!, id: 'past' })
    for (const sessionId of ['a', 'past']) {
      expect(await service.command('desktop', { type: 'pin', sessionId, pinned: true })).toEqual({ ok: true })
      await service.command('desktop', { type: 'rename', sessionId, title: 'Renamed' })
      expect(stored.get(sessionId)).toMatchObject({ pinned: true, title: 'Renamed' })
    }
  })

  it('keeps reachable paths, warns about unreachable files, and carries vision data', () => {
    const turn = buildSessionTurn({
      text: 'look',
      attachments: [
        { name: 'inside', kind: 'file', path: '/work/inside.txt' },
        { name: 'outside', kind: 'file', path: '/other/outside.txt' },
        { name: 'picture', kind: 'image', path: '/other/picture.png', dataUrl: 'data:image/png;base64,abc' }
      ]
    }, { mode: 'check-in', permissionMode: 'manual', plan: null }, ['/work'], [])
    expect(turn.message.content).toEqual([
      { type: 'text', text: expect.stringContaining('Attached files (available on disk):\n- /work/inside.txt') },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }
    ])
    expect(turn.message.content).toEqual([
      { type: 'text', text: expect.stringContaining('/other/outside.txt') },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }
    ])
    expect(JSON.stringify(turn.message.content)).not.toContain('/other/picture.png')
  })

  it('names a chat for its Documents folder and lists its attachments, and points them to the documents tools', async () => {
    const { service, deps, running } = harness()
    ;(deps as SessionDependencies).documents = () => true
    await service.command('desktop', {
      type: 'send', sessionId: 'a',
      input: {
        text: 'Please turn the sales figures into a budget for next year',
        attachments: [{ name: 'sales.csv', kind: 'file', path: '/other/sales.csv' }]
      }
    })
    expect(service.chatContext('a')).toEqual({
      sessionId: 'a',
      chatName: 'Please turn the sales figures into a',
      attachments: ['/other/sales.csv']
    })
    const content = running.get('a')!.messages.at(-1)!.content as string
    expect(content).toContain('only the documents tools can open')
    expect(content).not.toContain('OUTSIDE')
  })

  it('takes no file paths from a phone', async () => {
    const { service } = harness()
    service.connect('phone', 'a')
    const input = { text: 'read it', attachments: [{ name: 'secrets.json', kind: 'file' as const, path: '/home/me/secrets.json' }] }
    expect(await service.command('phone', { type: 'send', sessionId: 'a', input }, 'phone')).toEqual({ ok: true })
    expect(service.chatContext('a').attachments).toEqual([])
  })

  it('owns a running chat, saves its first message, and resumes a reconnected client', async () => {
    const { service, stored, running } = harness()
    expect(await send(service)).toEqual({ ok: true })
    expect(stored.get('a')?.history).toEqual([{ role: 'user', content: expect.stringContaining('### Recipe: Recipe') }])
    expect(stored.get('a')?.model).toBe('test-model')
    expect(running.get('a')?.options).toEqual({ mode: 'check-in', permissionMode: 'manual', plan: null })

    running.get('a')!.emit({ type: 'assistant_text', text: 'answer' })
    service.disconnect('desktop')
    running.get('a')!.emit({ type: 'done', reason: 'final' })
    const snapshot = service.connect('desktop', 'new')
    expect(snapshot.activeId).toBe('a')
    expect(snapshot.sessions[0].entries).toContainEqual({ kind: 'assistant', text: 'answer' })
    expect(snapshot.sessions[0].busy).toBe(false)
    expect(stored.get('a')?.history.at(-1)).toEqual({ role: 'assistant', content: 'answer' })
  })

  it('makes a chat visible to both clients without changing their selection or drafts', async () => {
    const { service, updates } = harness()
    service.connect('phone', 'phone-initial')
    await service.command('desktop', { type: 'create', sessionId: 'b' })
    const action = updates.find((u) => u.action?.type === 'create' && u.action.sessionId === 'b')?.action
    expect(action).toEqual({ type: 'create', sessionId: 'b', activate: false })
    expect(service.snapshot('phone').activeId).toBe('a')
    expect(service.snapshot('desktop').activeId).toBe('b')

    const phone = reduceSessions(initSessions('a'), { type: 'update', sessionId: 'a', update: (s) => ({ ...s, draft: { ...s.draft, input: 'phone draft' } }) })
    const after = reduceSessions(phone, { type: 'turn_started', sessionId: 'a', message: { role: 'user', content: 'desktop' }, entry: { kind: 'user', text: 'desktop' }, clearDraft: false })
    expect(after.byId.a.draft.input).toBe('phone draft')
  })

  it('locks existing, new and reopened chats while leaving saved chat permissions transient', async () => {
    const { service, stored, running, updates } = harness('ask-per-tool')
    const persist = vi.fn()
    expect(service.snapshot('desktop').sessions[0].permissionMode).toBe('ask-per-tool')
    await send(service)
    expect(running.get('a')?.options.permissionMode).toBe('ask-per-tool')
    expect(() => service.setPermissionModeLock('allow-all', persist)).toThrow(/running chats/)
    expect(persist).not.toHaveBeenCalled()
    running.get('a')?.emit({ type: 'done', reason: 'final' })
    expect(stored.get('a')).not.toHaveProperty('permissionMode')
    expect(await service.command('desktop', { type: 'patch', sessionId: 'a', patch: { permissionMode: 'manual' } }))
      .toMatchObject({ ok: false, message: expect.stringContaining('locked') })

    const saved = stored.get('a')!
    stored.set('past', { ...saved, id: 'past' })
    await service.command('desktop', { type: 'create', sessionId: 'b' })
    expect(() => service.setPermissionModeLock('allow-all', () => { throw new Error('disk full') })).toThrow('disk full')
    expect(service.snapshot('desktop').permissionModeLock).toBe('ask-per-tool')
    service.setPermissionModeLock('allow-all', persist)
    expect(persist).toHaveBeenCalledWith('allow-all')
    expect(updates.at(-1)?.action).toEqual({ type: 'permission_mode_lock', mode: 'allow-all' })
    await service.command('desktop', { type: 'open', sessionId: 'past' })
    expect(service.snapshot('desktop').sessions.map((s) => s.permissionMode)).toEqual(['allow-all', 'allow-all', 'allow-all'])

    service.setPermissionModeLock(null, persist)
    expect(persist).toHaveBeenLastCalledWith(null)
    expect(service.snapshot('desktop').sessions.map((s) => s.permissionMode)).toEqual(['manual', 'manual', 'manual'])
    expect(await service.command('desktop', { type: 'patch', sessionId: 'b', patch: { permissionMode: 'ask-per-tool' } })).toEqual({ ok: true })
  })

  it('answers a prompt once, then sends the resolution to the other client', async () => {
    const { service, running, deps, updates } = harness()
    await send(service)
    running.get('a')!.emit({ type: 'tool_approval_request', id: 'p', server: 'fs', tool: 'write', args: {} })
    expect(await service.command('desktop', { type: 'answer', sessionId: 'a', kind: 'approval', id: 'p', decision: 'always' })).toEqual({ ok: true })
    expect(await service.command('desktop', { type: 'answer', sessionId: 'a', kind: 'approval', id: 'p', decision: 'deny' })).toEqual({ ok: false })
    expect(deps.answer).toHaveBeenCalledTimes(1)
    expect(deps.answer).toHaveBeenCalledWith(expect.objectContaining({ decision: 'always' }))
    expect(updates.filter((u) => u.action?.type === 'prompt_answered')).toHaveLength(1)
    expect(service.snapshot('desktop').sessions[0].approvals).toEqual([])
  })

  it('hands an unused influence only to the client that wrote it, even after reconnect', async () => {
    const { service, running } = harness()
    service.connect('phone', 'phone')
    await send(service)
    await service.command('phone', { type: 'influence', sessionId: 'a', item: { id: 'i', text: 'wait', content: 'wait', mode: 'step' } })
    service.disconnect('phone')
    running.get('a')!.emit({ type: 'done', reason: 'aborted' })
    const phone = service.connect('phone', 'new')
    expect(phone.returned.a).toEqual([expect.objectContaining({ id: 'i', text: 'wait', origin: 'phone' })])
    expect(service.snapshot('desktop').returned).toEqual({})
    const state = reduceSessions(initSessions('a'), { type: 'influence_restored', sessionId: 'a', ids: ['i'], items: phone.returned.a, origin: 'phone' })
    expect(state.byId.a.draft.input).toBe('wait')
    await service.command('phone', { type: 'claim_returned', sessionId: 'a', ids: ['i'] })
    expect(service.snapshot('phone').returned).toEqual({})
  })

  it('hands back an influence immediately if the turn has just ended', async () => {
    const { service } = harness()
    const item = { id: 'i', text: 'late', content: 'late', mode: 'step' as const }
    expect(await service.command('desktop', { type: 'influence', sessionId: 'a', item })).toEqual({ ok: false })
    expect(service.snapshot('desktop').returned.a).toEqual([expect.objectContaining({ id: 'i', text: 'late' })])
  })

  it('keeps a client on a chat that exists after its chat is deleted while another client looks elsewhere', async () => {
    const { service } = harness()
    service.connect('phone', 'phone')
    await service.command('phone', { type: 'create', sessionId: 'b' })
    await service.command('desktop', { type: 'remove', sessionId: 'a', fallbackId: 'f' })
    expect(await send(service, 'desktop', 'f')).toEqual({ ok: true })
  })

  it('never puts a queued message into the composer of a client that did not type it', async () => {
    const { service, running, updates } = harness()
    service.connect('phone', 'phone')
    await send(service)
    await service.command('phone', { type: 'influence', sessionId: 'a', item: { id: 'i', text: 'from phone', content: 'from phone', mode: 'followup' } })
    running.get('a')!.emit({ type: 'done', reason: 'aborted' })
    const mirror = (clientId: string) => updates.reduce(
      (state, u) => u.action ? reduceSessions(state, actionForClient(u.action, clientId)) : state, initSessions('a'))
    expect(mirror('desktop').byId.a.draft.input).toBe('')
    expect(mirror('desktop').byId.a.queued).toEqual([])
    expect(mirror('phone').byId.a.draft.input).toBe('from phone')
  })

  it('targets audio to its sender, and marks a background completion unseen for that client', async () => {
    const { service, running, updates } = harness()
    service.connect('phone', 'phone')
    await send(service)
    running.get('a')!.emit({ type: 'audio', format: 'wav', base64: 'test' })
    expect(updates.at(-1)?.target).toBe('desktop')
    await service.command('phone', { type: 'create', sessionId: 'b' })
    running.get('a')!.emit({ type: 'done', reason: 'final' })
    expect(service.snapshot('phone').sessions.find((s) => s.id === 'a')?.unseen).toBe(true)
    expect(service.snapshot('desktop').sessions.find((s) => s.id === 'a')?.unseen).toBe(false)
  })

  it('saves title, rename and compaction centrally', async () => {
    const { service, stored, running } = harness()
    await send(service)
    running.get('a')!.emit({ type: 'assistant_text', text: 'answer' })
    running.get('a')!.emit({ type: 'done', reason: 'final' })
    await Promise.resolve()
    expect(stored.get('a')?.title).toBe('A title')
    await service.command('desktop', { type: 'rename', sessionId: 'a', title: 'Chosen title' })
    expect(stored.get('a')?.title).toBe('Chosen title')
    await service.command('desktop', { type: 'compact', sessionId: 'a' })
    expect(stored.get('a')?.history).toEqual([{ role: 'user', content: 'summary' }])
  })

  it('records save failures for retry without stopping the turn', async () => {
    const { service, deps, stored } = harness()
    vi.spyOn(deps.history, 'write').mockImplementationOnce(() => { throw new Error('disk full') })
    expect(await send(service)).toEqual({ ok: true })
    expect(service.snapshot('desktop').sessions[0].saveError).toContain('disk full')
    await service.command('desktop', { type: 'retry_save', sessionId: 'a' })
    expect(stored.has('a')).toBe(true)
    expect(service.snapshot('desktop').sessions[0].saveError).toBeUndefined()
  })
})
