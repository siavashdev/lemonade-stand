import type {
  AgentEvent, ChatMessage, ContextBreakdown, InfluenceMode, MessageAttachment, PermissionMode, Recipe,
  SessionSummary, StoredSession, TranscriptEntry, TurnOptions
} from '@shared/types'
import {
  initSessions, reduceSessions, toStoredSession,
  type QueuedInfluence, type SessionRuntime, type SessionsState, type SharedSessionAction
} from '@shared/sessions'
import {
  buildSessionTurn, buildUserContent, isPermissionMode, type SessionBroadcast, type SessionCommand,
  type SessionCommandResult, type SessionSnapshot
} from '@shared/session-protocol'
import type { ChatContext } from '../documents/protocol'

interface HistoryStore {
  list(): SessionSummary[]
  read(id: string): StoredSession | null
  write(session: StoredSession): SessionSummary[]
  delete(id: string): SessionSummary[]
  rename(id: string, title: string): SessionSummary[]
  clear(): SessionSummary[]
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)
}

// A short name for a chat that has no title yet: how its first message starts.
function firstWords(text = '', attachment?: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  if (line.length <= 40) return line || attachment?.replace(/\.[^.]+$/, '') || 'Chat'
  const space = line.lastIndexOf(' ', 40)
  return line.slice(0, space > 20 ? space : 40)
}

/** The command without any file paths among its attachments. */
function withoutPaths(command: Extract<SessionCommand, { type: 'send' | 'influence' }>): SessionCommand {
  const strip = (list: MessageAttachment[] | undefined) =>
    Array.isArray(list)
      ? list.map((a) => {
          if (!a || typeof a !== 'object') return a
          const { path: _path, ...rest } = a
          return rest
        })
      : list
  return command.type === 'send'
    ? { ...command, input: { ...command.input, attachments: strip(command.input?.attachments) } }
    : { ...command, item: { ...command.item, attachments: strip(command.item?.attachments) } }
}

export interface SessionDependencies {
  history: HistoryStore
  model(): string | undefined
  roots(): string[]
  /** Whether the Documents tools are connected. */
  documents?(): boolean
  recipes(): Recipe[]
  suggestTitle(history: ChatMessage[]): Promise<string>
  compact(history: ChatMessage[]): Promise<ChatMessage[] | null>
  breakdown(history: ChatMessage[]): Promise<ContextBreakdown>
  run(sessionId: string, messages: ChatMessage[], options: TurnOptions, emit: (event: AgentEvent) => void, origin: string, checkpoint: (history: ChatMessage[]) => void): Promise<void>
  influence(sessionId: string, id: string, content: ChatMessage['content'], mode: InfluenceMode): boolean
  cancel(sessionId: string): boolean
  permission(sessionId: string, mode: TurnOptions['permissionMode']): void
  answer(command: Extract<SessionCommand, { type: 'answer' }>): boolean
  log(error: unknown): void
}

interface ClientState {
  activeId: string
  connected: boolean
  seen: Record<string, number>
  returned: Record<string, QueuedInfluence[]>
}

/** Canonical interactive chats. No Electron or React: desktop and remote clients use the same service. */
export class SessionService {
  private state: SessionsState | undefined
  // Starts past anything an earlier run handed out, so a client that outlived it
  // gets a snapshot instead of ignoring the new updates as old.
  private sequence = Date.now()
  private readonly clients = new Map<string, ClientState>()
  private readonly saved = new Map<string, number>()
  private readonly titles = new Map<string, number>()
  private readonly finished = new Map<string, number>()
  private readonly compacting = new Set<string>()
  private readonly listeners = new Set<(update: SessionBroadcast) => void>()
  private readonly replay: SessionBroadcast[] = []
  private historyError?: string

  constructor(private readonly deps: SessionDependencies, private readonly initialPermissionModeLock: PermissionMode | null = null) {}

  setPermissionModeLock(mode: PermissionMode | null, persist: (mode: PermissionMode | null) => void): void {
    if (!this.state) throw new Error('Connect the session client first')
    if ((this.state.permissionModeLock ?? null) === mode) return
    if (this.active > 0) throw new Error('Stop or finish all running chats before changing the permission lock.')
    persist(mode)
    this.dispatch({ type: 'permission_mode_lock', mode })
  }

  subscribe(listener: (update: SessionBroadcast) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get active(): number {
    return this.state ? Object.values(this.state.byId).filter((s) => s.busy).length : 0
  }

  /** Anything using the model: running turns, and chats being compacted. */
  get working(): boolean {
    return this.active > 0 || this.compacting.size > 0
  }

  hasClient(id: string): boolean {
    return this.clients.has(id)
  }

  list(): SessionSummary[] {
    try {
      const history = this.deps.history.list()
      this.historyError = undefined
      return history
    } catch (error) {
      this.deps.log(error)
      this.historyError = String(error)
      return []
    }
  }

  connect(clientId: string, initialId: string): SessionSnapshot {
    if (!validId(initialId)) throw new Error('Invalid session id')
    if (!this.state) this.state = initSessions(initialId, this.initialPermissionModeLock)
    const old = this.clients.get(clientId)
    const client = old ?? {
      activeId: this.state.activeId, connected: true, seen: {}, returned: {}
    }
    if (!this.state.byId[client.activeId]) client.activeId = this.state.activeId
    client.connected = true
    client.seen[client.activeId] = this.sequence
    this.clients.set(clientId, client)
    if (old) this.state = { ...this.state, activeId: client.activeId }
    return this.snapshot(clientId)
  }

  disconnect(clientId: string): void {
    const client = this.clients.get(clientId)
    if (client) client.connected = false
  }

  snapshot(clientId: string): SessionSnapshot {
    if (!this.state || !this.clients.has(clientId)) throw new Error('Connect the session client first')
    const client = this.clients.get(clientId)!
    return {
      clientId, sequence: this.sequence, activeId: client.activeId,
      permissionModeLock: this.state.permissionModeLock,
      sessions: Object.values(this.state.byId).map((s) => ({
        ...s,
        draft: { input: '', attachments: [], recipeIds: [] },
        napkin: null,
        unseen: (this.finished.get(s.id) ?? 0) > (client.seen[s.id] ?? 0)
      })),
      history: this.list(),
      ...(this.historyError ? { historyError: this.historyError } : {}),
      returned: structuredClone(client.returned)
    }
  }

  replayAfter(sequence: number): SessionBroadcast[] {
    return this.replay.filter((item) => item.sequence > sequence)
  }

  historyChanged(): void {
    const history = this.list()
    this.broadcast({ history, ...(this.historyError ? { historyError: this.historyError } : {}) })
  }

  private broadcast(update: Omit<SessionBroadcast, 'sequence'>): void {
    const item = { sequence: ++this.sequence, ...update }
    this.replay.push(item)
    if (this.replay.length > 300) this.replay.shift()
    for (const listener of this.listeners) listener(item)
  }

  private dispatch(action: SharedSessionAction, origin?: string, target?: string): void {
    if (!this.state) return
    this.state = reduceSessions(this.state, action)
    if (action.type === 'event' && action.event.type === 'done') {
      const next = this.sequence + 1
      this.finished.set(action.sessionId, next)
      for (const client of this.clients.values()) {
        if (client.connected && client.activeId === action.sessionId) client.seen[action.sessionId] = next
      }
    }
    this.broadcast({ action, origin, target })
  }

  event(sessionId: string, event: AgentEvent, origin?: string): void {
    if (!this.state?.byId[sessionId]) return
    if (event.type === 'done') this.returnQueued(sessionId)
    this.dispatch({ type: 'event', sessionId, event, ...(event.type === 'done' ? { restoreQueued: false } : {}) },
      origin, event.type === 'audio' ? origin : undefined)
    if (event.type === 'done') {
      this.checkpoints.delete(sessionId)
      this.persist(sessionId)
      this.title(sessionId)
      void this.breakdown(sessionId)
    }
  }

  /** A chat as the Documents tools know it: a name for its folder, and what was attached. */
  chatContext(sessionId: string): ChatContext {
    const s = this.runtime(sessionId)
    const sent = (s?.entries ?? []).flatMap((e) => (e.kind === 'user' ? [e] : []))
    const attachments = sent.flatMap((e) => (e.attachments ?? []).flatMap((a) => (a.path ? [a.path] : [])))
    return { sessionId, chatName: s?.title || firstWords(sent[0]?.text, sent[0]?.attachments?.[0]?.name), attachments }
  }

  private runtime(id: string): SessionRuntime | undefined {
    return this.state?.byId[id]
  }

  private readonly checkpoints = new Map<string, ChatMessage[]>()

  private checkpoint(id: string, history: ChatMessage[]): void {
    if (!this.runtime(id)?.busy) return
    this.checkpoints.set(id, history)
    this.persist(id, true)
  }

  conversation(id: string): StoredSession | null {
    if (!validId(id)) throw new Error('Invalid session id')
    const live = this.runtime(id)
    return live ? this.stored(live) : this.deps.history.read(id)
  }

  async command(clientId: string, command: SessionCommand, source: 'desktop' | 'phone' = 'desktop'): Promise<SessionCommandResult> {
    if (!this.state) throw new Error('Connect the session client first')
    const client = this.clients.get(clientId)
    if (!client) throw new Error('Unknown session client')
    if (!command || !validId(command.sessionId)) throw new Error('Invalid session id')
    if (source === 'phone' && (command.type === 'send' || command.type === 'influence')) {
      if (this.state.permissionModeLock === 'allow-all') {
        return { ok: false, message: 'Allow all is locked on the computer. Send messages from the computer or change the lock there.' }
      }
      const s = this.runtime(command.sessionId)
      if (s?.permissionMode === 'allow-all') {
        this.dispatch({ type: 'patch', sessionId: s.id, patch: { permissionMode: 'ask-per-tool' } }, clientId)
        if (s.busy) this.deps.permission(s.id, 'ask-per-tool')
      }
      // A phone has no files on this computer to attach, so a path it sends is not one.
      command = withoutPaths(command)
    }
    switch (command.type) {
      case 'create':
        if (!this.runtime(command.sessionId)) this.dispatch({ type: 'create', sessionId: command.sessionId, activate: false }, clientId)
        this.select(clientId, command.sessionId)
        return { ok: true }
      case 'select':
        return { ok: this.select(clientId, command.sessionId) }
      case 'open': {
        if (!this.runtime(command.sessionId)) {
          const saved = this.deps.history.read(command.sessionId)
          if (!saved) return { ok: false, message: 'Could not open the saved conversation. It may be damaged or missing.' }
          this.dispatch({ type: 'open', session: saved, activate: false }, clientId)
          this.saved.set(command.sessionId, 0)
        }
        this.select(clientId, command.sessionId)
        return { ok: true }
      }
      case 'send': {
        const s = this.runtime(command.sessionId)
        if (!s) return { ok: false, message: 'The session is no longer open.' }
        if (s.busy || this.compacting.has(s.id)) return { ok: false, message: 'This chat is already working.' }
        if (typeof command.input?.text !== 'string' || (!command.input.text.trim() && !command.input.attachments?.length)) {
          return { ok: false, message: 'Enter a message or attach a file.' }
        }
        if (command.input.attachments !== undefined && (!Array.isArray(command.input.attachments) ||
          command.input.attachments.some((a) => !a || typeof a.name !== 'string' || (a.kind !== 'image' && a.kind !== 'file')))) {
          return { ok: false, message: 'Invalid attachment.' }
        }
        if (command.input.recipeIds !== undefined && (!Array.isArray(command.input.recipeIds) || command.input.recipeIds.some((id) => typeof id !== 'string'))) {
          return { ok: false, message: 'Invalid recipe list.' }
        }
        const mode = command.input.change?.mode ?? s.mode
        const current = command.input.change && 'plan' in command.input.change ? command.input.change.plan : s.plan
        const plan = current && current.status !== 'done' ? current : null
        const turn = buildSessionTurn(command.input, { mode, permissionMode: s.permissionMode, plan }, this.deps.roots(), this.deps.recipes(), this.deps.documents?.())
        const history = [...s.history, turn.message]
        this.dispatch({
          type: 'turn_started', sessionId: s.id, message: turn.message, entry: turn.entry,
          options: turn.options, clearDraft: false, startedAt: Date.now()
        }, clientId)
        this.persist(s.id)
        try {
          void this.deps.run(s.id, history, turn.options, (event) => this.event(s.id, event, clientId), clientId,
            (checkpoint) => this.checkpoint(s.id, checkpoint))
            .catch((error) => this.failed(s.id, error))
        } catch (error) {
          this.failed(s.id, error)
        }
        return { ok: true }
      }
      case 'fork': {
        if (source !== 'desktop') return { ok: false, message: 'Message actions are only available on the computer.' }
        return this.fork(clientId, command)
      }
      case 'influence': {
        const s = this.runtime(command.sessionId)
        if (!command.item || typeof command.item.id !== 'string' || !command.item.id ||
          typeof command.item.text !== 'string' || !['step', 'interrupt', 'followup'].includes(command.item.mode)) {
          return { ok: false, message: 'Invalid influence.' }
        }
        if (command.item.attachments !== undefined && (!Array.isArray(command.item.attachments) ||
          command.item.attachments.some((a) => !a || typeof a.name !== 'string' || (a.kind !== 'image' && a.kind !== 'file')))) {
          return { ok: false, message: 'Invalid attachment.' }
        }
        const content = buildUserContent(command.item.text, command.item.attachments ?? [], this.deps.roots(), this.deps.documents?.())
        const item = { ...command.item, origin: clientId, content }
        // A message on a rejection means the text was not handed back.
        if (!s) return { ok: false, message: 'The session is no longer open.' }
        if (!s.busy) {
          this.returnItems(s.id, [item])
          return { ok: false }
        }
        if (s.queued.some((q) => q.id === item.id)) return { ok: true }
        this.dispatch({ type: 'influence_queued', sessionId: s.id, item, clearDraft: false }, clientId)
        try {
          if (this.deps.influence(s.id, item.id, item.content, item.mode)) return { ok: true }
        } catch (error) {
          this.deps.log(error)
        }
        this.returnItems(s.id, [item])
        return { ok: false }
      }
      case 'cancel':
        this.deps.cancel(command.sessionId)
        return { ok: true }
      case 'patch': {
        const s = this.runtime(command.sessionId)
        if (!s) return { ok: false }
        const patch = command.patch
        if (!patch || typeof patch !== 'object') return { ok: false, message: 'Invalid session change.' }
        if (patch.permissionMode !== undefined && !isPermissionMode(patch.permissionMode)) {
          return { ok: false, message: 'Invalid permission mode.' }
        }
        if (patch.permissionMode !== undefined && this.state.permissionModeLock) {
          return { ok: false, message: 'Permission mode is locked in Developer Settings on the computer.' }
        }
        if (patch.mode !== undefined && patch.mode !== 'check-in' && patch.mode !== 'plan' && patch.mode !== 'hands-free') {
          return { ok: false, message: 'Invalid agent mode.' }
        }
        if (patch.plan !== undefined && patch.plan !== null &&
          (!Array.isArray(patch.plan.steps) || !['draft', 'running', 'paused', 'done'].includes(patch.plan.status) ||
            (patch.plan.summary !== undefined && typeof patch.plan.summary !== 'string') ||
            patch.plan.steps.some((step) => !step || typeof step.title !== 'string' || !['pending', 'in-progress', 'completed'].includes(step.status)))) {
          return { ok: false, message: 'Invalid plan.' }
        }
        const safe = {
          ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
          ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
          ...('plan' in patch ? { plan: patch.plan } : {})
        }
        this.dispatch({ type: 'patch', sessionId: s.id, patch: safe }, clientId)
        if (patch.permissionMode !== undefined && s.busy) this.deps.permission(s.id, patch.permissionMode)
        if (patch.mode !== undefined || 'plan' in patch) this.persist(s.id)
        return { ok: true }
      }
      case 'add_entry':
        if (!this.runtime(command.sessionId)) return { ok: false }
        this.dispatch({ type: 'add_entry', sessionId: command.sessionId, entry: command.entry }, clientId)
        if (!this.runtime(command.sessionId)?.busy) this.persist(command.sessionId)
        return { ok: true }
      case 'answer': {
        const s = this.runtime(command.sessionId)
        if (!s || !this.promptExists(s, command)) return { ok: false }
        if (command.kind === 'approval') {
          if (!['approve', 'deny', 'always', 'always-server'].includes(String(command.decision))) return { ok: false }
          const prompt = s.approvals.find((p) => p.id === command.id)
          if (prompt?.explicit && command.decision !== 'approve' && command.decision !== 'deny') return { ok: false }
        }
        if (command.kind === 'limit' && typeof command.decision !== 'boolean') return { ok: false }
        if (command.kind === 'plan' && command.decision !== null && command.decision !== 'check-in' && command.decision !== 'hands-free') return { ok: false }
        if (command.kind === 'napkin' && (!command.choice || !s.napkinChoice?.choices.some((c) => c.id === command.choice))) return { ok: false }
        if (command.kind === 'pitcher' && (!command.result || typeof command.result.saved !== 'boolean' || typeof command.result.name !== 'string')) return { ok: false }
        const choice = command.kind === 'napkin' ? command.choice : undefined
        const mode = command.kind === 'plan' && (command.decision === 'check-in' || command.decision === 'hands-free')
          ? command.decision : undefined
        const answered = this.deps.answer(command)
        this.dispatch({ type: 'prompt_answered', sessionId: s.id, kind: command.kind, id: command.id, choice, ...(answered ? { mode } : {}) }, clientId)
        if (answered && mode) this.persist(s.id)
        return { ok: answered }
      }
      case 'compact': {
        const s = this.runtime(command.sessionId)
        if (!s || s.busy || this.compacting.has(s.id)) return { ok: false, message: 'This chat is already working.' }
        this.compacting.add(s.id)
        try {
          const history = s.history
          const compacted = await this.deps.compact(history)
          if (this.runtime(s.id)?.history !== history) return { ok: false, message: 'The conversation changed while it was compacting; try again.' }
          const note = compacted ? 'Compacted older messages to free up context.'
            : 'Nothing to compact yet , the conversation is still short.'
          this.dispatch({ type: 'compacted', sessionId: s.id, history: compacted ?? history, note }, clientId)
          if (compacted) {
            this.persist(s.id)
            void this.breakdown(s.id)
          }
          return { ok: true }
        } finally {
          this.compacting.delete(s.id)
        }
      }
      case 'breakdown':
        await this.breakdown(command.sessionId)
        return { ok: true }
      case 'retry_save':
        this.persist(command.sessionId, true)
        return { ok: true }
      case 'remove': {
        const s = this.runtime(command.sessionId)
        if (s?.busy) this.deps.cancel(s.id)
        if (!validId(command.fallbackId)) return { ok: false, message: 'Invalid fallback session id.' }
        const history = this.deps.history.delete(command.sessionId)
        this.saved.delete(command.sessionId)
        this.checkpoints.delete(command.sessionId)
        this.titles.delete(command.sessionId)
        this.finished.delete(command.sessionId)
        const viewers = [...this.clients.values()].filter((c) => c.activeId === command.sessionId)
        this.dispatch({ type: 'remove', sessionId: command.sessionId, fallbackId: command.fallbackId }, clientId)
        // Each client looking at it moves to the fallback, so it has to exist here
        // even when the shared state was showing something else.
        if (viewers.length) this.dispatch({ type: 'create', sessionId: command.fallbackId, activate: false }, clientId)
        for (const c of viewers) c.activeId = command.fallbackId
        this.broadcast({ history })
        return { ok: true }
      }
      case 'rename': {
        const title = command.title.trim().slice(0, 80)
        if (!title) return { ok: false, message: 'A title is required.' }
        if (this.runtime(command.sessionId)) {
          this.dispatch({ type: 'title', sessionId: command.sessionId, title, force: true }, clientId)
          this.persist(command.sessionId, true)
        } else this.broadcast({ history: this.deps.history.rename(command.sessionId, title) })
        return { ok: true }
      }
      case 'pin': {
        if (source !== 'desktop' || typeof command.pinned !== 'boolean') {
          return { ok: false, message: 'Invalid pin request.' }
        }
        const s = this.runtime(command.sessionId)
        const saved = s ? null : this.deps.history.read(command.sessionId)
        if (s?.history.length) {
          this.dispatch({ type: 'pin', sessionId: s.id, pinned: command.pinned }, clientId)
          this.persist(s.id, true)
          if (this.runtime(s.id)?.saveError) return { ok: false, message: 'Could not save the pin. Retry saving the chat.' }
        } else if (saved) {
          this.broadcast({ history: this.deps.history.write({ ...saved, pinned: command.pinned }) })
        } else return { ok: false, message: 'Could not open the conversation to update its pin.' }
        return { ok: true }
      }
      case 'reset': {
        for (const s of Object.values(this.state.byId)) if (s.busy) this.deps.cancel(s.id)
        const history = this.deps.history.clear()
        this.saved.clear()
        this.checkpoints.clear()
        this.titles.clear()
        this.finished.clear()
        this.dispatch({ type: 'reset', sessionId: command.sessionId }, clientId)
        for (const c of this.clients.values()) c.activeId = command.sessionId
        this.broadcast({ history })
        return { ok: true }
      }
      case 'claim_returned': {
        const returned = client.returned[command.sessionId]
        if (returned) {
          const remaining = returned.filter((item) => !command.ids.includes(item.id))
          if (remaining.length) client.returned[command.sessionId] = remaining
          else delete client.returned[command.sessionId]
        }
        return { ok: true }
      }
    }
  }

  private async fork(clientId: string, command: Extract<SessionCommand, { type: 'fork' }>): Promise<SessionCommandResult> {
    const original = this.runtime(command.sessionId)
    if (!original || original.busy || this.compacting.has(original.id)) {
      return { ok: false, message: 'Wait until the conversation is idle before branching.' }
    }
    const { newId, index, action } = command
    if (!validId(newId) || this.runtime(newId) || this.deps.history.read(newId) ||
        !Number.isInteger(index) || index < 0) {
      return { ok: false, message: 'Invalid conversation branch.' }
    }
    const selected = original.entries[index]
    if (selected?.kind !== 'user' && (selected?.kind !== 'assistant' || selected.streaming)) {
      return { ok: false, message: 'Choose a completed chat message to branch from.' }
    }
    let end = index + 1
    let prompt: Extract<TranscriptEntry, { kind: 'user' }> | undefined
    if (action === 'edit' && selected.kind === 'user' && typeof command.text === 'string') {
      end = index
      prompt = { ...selected, text: command.text.trim() }
    } else if (action === 'regenerate' && selected.kind === 'assistant') {
      end = index
      while (end > 0) {
        const entry = original.entries[--end]
        if (entry.kind === 'user') {
          prompt = entry
          break
        }
      }
      if (!prompt) return { ok: false, message: 'There is no user message to regenerate from.' }
    } else if (action !== 'branch') {
      return { ok: false, message: 'Invalid message action.' }
    }
    if (prompt && !prompt.text.trim() && !prompt.attachments?.length) {
      return { ok: false, message: 'Enter a message or attach a file.' }
    }

    const entries = original.entries.slice(0, end).filter(
      (entry): entry is Extract<TranscriptEntry, { kind: 'user' | 'assistant' }> =>
        entry.kind === 'user' || (entry.kind === 'assistant' && !entry.streaming)
    )
    const options: TurnOptions = {
      mode: original.mode, permissionMode: this.state?.permissionModeLock ?? 'manual', plan: null
    }
    const recipes = this.deps.recipes()
    const roots = this.deps.roots()
    const documents = this.deps.documents?.()
    const inputFor = (entry: Extract<TranscriptEntry, { kind: 'user' }>) => ({
      text: entry.text, attachments: entry.attachments,
      recipeIds: entry.recipeIds ?? recipes.filter((recipe) => entry.recipes?.includes(recipe.name)).map((recipe) => recipe.id)
    })
    const history: ChatMessage[] = entries.map((entry) => entry.kind === 'user'
      ? buildSessionTurn(inputFor(entry), options, roots, recipes, documents).message
      : { role: 'assistant', content: entry.text })
    const now = Date.now()
    this.dispatch({ type: 'open', activate: false, session: {
      id: newId, title: '', createdAt: now, updatedAt: now, messageCount: history.length,
      mode: options.mode, plan: null, entries, history,
      ...(action === 'branch' ? { branchPoint: entries.length - 1 } : {})
    } }, clientId)
    this.select(clientId, newId)
    if (prompt) return this.command(clientId, { type: 'send', sessionId: newId, input: inputFor(prompt) })
    this.persist(newId)
    void this.breakdown(newId)
    return { ok: true }
  }

  private select(clientId: string, sessionId: string): boolean {
    if (!this.state?.byId[sessionId]) return false
    const client = this.clients.get(clientId)
    if (!client) return false
    client.activeId = sessionId
    client.seen[sessionId] = this.sequence
    this.state = { ...this.state, activeId: sessionId }
    return true
  }

  private promptExists(s: SessionRuntime, command: Extract<SessionCommand, { type: 'answer' }>): boolean {
    switch (command.kind) {
      case 'approval': return s.approvals.some((p) => p.id === command.id)
      case 'limit': return s.stepLimit?.id === command.id
      case 'plan': return s.planApproval?.id === command.id
      case 'napkin': return s.napkinChoice?.id === command.id
      case 'pitcher': return s.pitcherProposal?.id === command.id
    }
  }

  private failed(sessionId: string, error: unknown): void {
    this.deps.log(error)
    if (!this.runtime(sessionId)?.busy) return
    this.returnQueued(sessionId)
    this.dispatch({ type: 'turn_failed', sessionId, message: String(error), restoreQueued: false })
    this.persist(sessionId)
    this.title(sessionId)
  }

  private returnQueued(sessionId: string): void {
    const queued = this.runtime(sessionId)?.queued ?? []
    const byOrigin = new Map<string, QueuedInfluence[]>()
    for (const item of queued) {
      const origin = item.origin
      if (!origin) continue
      byOrigin.set(origin, [...byOrigin.get(origin) ?? [], item])
    }
    for (const items of byOrigin.values()) this.returnItems(sessionId, items)
  }

  private returnItems(sessionId: string, items: QueuedInfluence[]): void {
    for (const item of items) {
      const origin = item.origin
      if (!origin) continue
      const client = this.clients.get(origin)
      if (client) {
        const existing = client.returned[sessionId] ?? []
        if (!existing.some((q) => q.id === item.id)) client.returned[sessionId] = [...existing, item]
      }
      this.dispatch({ type: 'influence_restored', sessionId, ids: [item.id], origin, items: [item] }, origin)
    }
  }

  private stored(s: SessionRuntime): StoredSession {
    const checkpoint = s.busy ? this.checkpoints.get(s.id) : undefined
    return toStoredSession(checkpoint ? { ...s, history: checkpoint } : s, this.deps.model())
  }

  private persist(sessionId: string, force = false): void {
    const s = this.runtime(sessionId)
    if (!s || !s.history.length || (!force && this.saved.get(s.id) === s.revision)) return
    try {
      const history = this.deps.history.write(this.stored(s))
      this.saved.set(s.id, s.revision)
      if (s.saveError) this.dispatch({ type: 'save_error', sessionId: s.id })
      this.broadcast({ history })
    } catch (error) {
      this.deps.log(error)
      const message = String(error)
      if (s.saveError !== message) this.dispatch({ type: 'save_error', sessionId: s.id, error: message })
    }
  }

  private title(sessionId: string): void {
    const s = this.runtime(sessionId)
    if (!s || s.title || s.busy || this.titles.get(s.id) === s.history.length ||
      !s.history.some((m) => m.role === 'user') || !s.history.some((m) => m.role === 'assistant')) return
    this.titles.set(s.id, s.history.length)
    void this.deps.suggestTitle(s.history).then((title) => {
      const current = this.runtime(s.id)
      if (title && current && !current.title) {
        this.dispatch({ type: 'title', sessionId: s.id, title })
        this.persist(s.id)
      }
    }).catch(this.deps.log)
  }

  private async breakdown(sessionId: string): Promise<void> {
    const s = this.runtime(sessionId)
    if (!s) return
    try {
      const breakdown = await this.deps.breakdown(s.history)
      if (this.runtime(sessionId)?.history !== s.history) return
      this.dispatch({ type: 'patch', sessionId, patch: { breakdown } })
    } catch (error) {
      this.deps.log(error)
      if (s.breakdown) this.dispatch({ type: 'patch', sessionId, patch: { breakdown: null } })
    }
  }
}
