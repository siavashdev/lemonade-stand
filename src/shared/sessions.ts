// The chat sessions the user is running side by side, as one pure reducer.
//
// Every session owns its own transcript, model history, plan, prompts and
// composer draft. Events from the main process arrive tagged with the session
// whose turn produced them and are applied to that session only, so a turn that
// keeps running while another session is on screen can never write into it.
// Which session is on screen is just `activeId`.
//
// No React or `window` in here: it is unit-tested in plain Node.

import type {
  AgentEvent,
  AgentMode,
  ChatMessage,
  ContextBreakdown,
  DoneReason,
  InfluenceMode,
  MessageAttachment,
  Napkin,
  NapkinChoice,
  PermissionMode,
  PitcherProposal,
  RunMode,
  SavedPlan,
  StoredSession,
  TranscriptEntry
} from '@shared/types'
import { endNotice } from '@shared/end-reasons'
import {
  normalizeAgentMode,
  normalizeSavedPlan,
  settlePlan,
  unfinishedPlanFrom
} from '@shared/plan-pin'

/** A tool call awaiting the user's approval decision. */
export interface PendingApproval {
  id: string
  server: string
  tool: string
  args: unknown
  filePreview?: { id: string; path: string; diff: string; warning?: string }
  mutationWarning?: string
  explicit?: boolean
}

/** A message the user sent while the agent was mid-turn. It sits in the composer's
 * queue until the agent folds it in (or the turn ends and it is handed back). */
export interface QueuedInfluence {
  id: string
  text: string
  attachments?: MessageAttachment[]
  content: ChatMessage['content']
  mode: InfluenceMode
  /** The client that typed it; only that client's composer gets it back. */
  origin?: string
}

/** What is typed into a session's composer but not sent yet. */
export interface Draft {
  input: string
  attachments: MessageAttachment[]
  recipeIds: string[]
  /** Position in the transcript while browsing earlier messages. */
  recalledEntryIndex?: number
}

export interface SessionRuntime {
  id: string
  /** The model-suggested title. Empty until one arrives; the saved file then
   * falls back to the start of the first message. */
  title: string
  pinned?: boolean
  /** Kept so continuing a Pitcher run's chat doesn't lose its outcome. */
  pourStatus?: StoredSession['pourStatus']
  pitcherRun?: StoredSession['pitcherRun']
  createdAt: number
  /** The visual transcript. */
  entries: TranscriptEntry[]
  branchPoint?: StoredSession['branchPoint']
  /** The model-facing messages from finished turns. */
  history: ChatMessage[]
  /** A turn is running. */
  busy: boolean
  turnStartedAt?: number
  turnEntryStart: number
  /** Messages the running turn has produced so far; added to `history` when it ends. */
  collected: ChatMessage[]
  /** Why the last turn ended, or null while one is running (or before the first). */
  endReason: DoneReason | null
  /** How far the agent goes on its own in this chat. */
  mode: AgentMode
  /** Tool approval mode for this live chat; not saved to History. */
  permissionMode: PermissionMode
  plan: SavedPlan | null
  /** Plan first: the model asked to carry out the plan and waits for the answer. */
  planApproval: { id: string; plan: SavedPlan } | null
  napkin: Napkin | null
  napkinChoice: { id: string; title: string; prompt: string; choices: NapkinChoice[] } | null
  pitcherProposal: { id: string; draft: PitcherProposal } | null
  approvals: PendingApproval[]
  stepLimit: { id: string; steps: number } | null
  queued: QueuedInfluence[]
  breakdown: ContextBreakdown | null
  draft: Draft
  /** Finished while another session was on screen, and not looked at since. */
  unseen: boolean
  /** Bumped whenever the saved content (transcript, history, title) changes. */
  revision: number
  saveError?: string
}

export interface SessionsState {
  /** The session on screen. */
  activeId: string
  byId: Record<string, SessionRuntime>
  permissionModeLock?: PermissionMode | null
}

export interface SessionPatch {
  mode?: AgentMode
  permissionMode?: PermissionMode
  plan?: SavedPlan | null
  breakdown?: ContextBreakdown | null
}

export type SessionStatus = 'needs-input' | 'running' | 'unseen' | 'idle'

export function createRuntime(id: string, createdAt: number = Date.now()): SessionRuntime {
  return {
    id,
    title: '',
    createdAt,
    entries: [],
    turnEntryStart: 0,
    history: [],
    busy: false,
    collected: [],
    endReason: null,
    mode: 'check-in',
    permissionMode: 'manual',
    plan: null,
    planApproval: null,
    napkin: null,
    napkinChoice: null,
    pitcherProposal: null,
    approvals: [],
    stepLimit: null,
    queued: [],
    breakdown: null,
    draft: { input: '', attachments: [], recipeIds: [] },
    unseen: false,
    revision: 0
  }
}

/** Bring a saved conversation back as an idle, up-to-date session. */
export function runtimeFromStored(session: StoredSession): SessionRuntime {
  const entries = settleReasoning(session.entries ?? [])
  const notice = session.interrupted ? endNotice('interrupted') : null
  const { branchPoint } = session
  const branchEntry = branchPoint !== undefined && Number.isInteger(branchPoint) ? entries[branchPoint] : undefined
  return {
    ...createRuntime(session.id, session.createdAt),
    title: session.title,
    pinned: session.pinned,
    pourStatus: session.pourStatus,
    pitcherRun: session.pitcherRun,
    entries: notice && !entries.some((entry) => entry.kind === 'warning' && entry.text === notice)
      ? [...entries, { kind: 'warning', text: notice }]
      : entries,
    ...(branchEntry?.kind === 'user' || (branchEntry?.kind === 'assistant' && !branchEntry.streaming) ? { branchPoint } : {}),
    endReason: session.interrupted ? 'interrupted' : null,
    history: session.history ?? [],
    mode: normalizeAgentMode(session.mode),
    plan: storedPlan(session)
  }
}

/** The saved plan, not running any more. An older file has no plan field and keeps
 * an unfinished one pinned in its history. */
function storedPlan(session: StoredSession): SavedPlan | null {
  if (session.plan !== undefined) return settlePlan(normalizeSavedPlan(session.plan))
  const steps = unfinishedPlanFrom(session.history ?? [])
  return steps ? { steps, status: 'paused' } : null
}

function withDefaultPermissions(s: SessionRuntime, lock?: PermissionMode | null): SessionRuntime {
  return { ...s, permissionMode: lock ?? 'manual' }
}

export function initSessions(id: string, permissionModeLock?: PermissionMode | null): SessionsState {
  return { activeId: id, byId: { [id]: withDefaultPermissions(createRuntime(id), permissionModeLock) }, permissionModeLock }
}

/** True when the session holds a question the agent is blocked on. */
export function needsInput(s: SessionRuntime): boolean {
  return (
    s.approvals.length > 0 ||
    s.stepLimit !== null ||
    s.napkinChoice !== null ||
    s.pitcherProposal !== null ||
    s.planApproval !== null
  )
}

export function sessionStatus(s: SessionRuntime): SessionStatus {
  if (needsInput(s)) return 'needs-input'
  if (s.busy) return 'running'
  if (s.unseen) return 'unseen'
  return 'idle'
}

/** What the other sessions (not the one on screen) are up to, for the History badge. */
export function otherSessions(state: SessionsState): Record<SessionStatus, number> {
  const counts: Record<SessionStatus, number> = { 'needs-input': 0, running: 0, unseen: 0, idle: 0 }
  for (const s of Object.values(state.byId)) {
    if (s.id !== state.activeId) counts[sessionStatus(s)]++
  }
  return counts
}

function firstUserText(history: ChatMessage[]): string {
  const first = history.find((m) => m.role === 'user')
  if (typeof first?.content === 'string') return first.content
  return (first?.content ?? [])
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join(' ')
}

/** A session's visible title, falling back to the start of its first message. */
export function sessionTitle(s: Pick<SessionRuntime, 'title' | 'history'>): string {
  return s.title || (firstUserText(s.history) || 'New conversation').trim().slice(0, 60)
}

/** The size hint shown in History: the user's and the assistant's messages. The
 * history also holds tool results and pinned system notes that nobody wrote or read. */
function countMessages(history: ChatMessage[]): number {
  return history.filter((m) => m.role === 'user' || m.role === 'assistant').length
}

/** The saved form of a session. */
export function toStoredSession(s: SessionRuntime, model?: string): StoredSession {
  return {
    id: s.id,
    title: sessionTitle(s),
    createdAt: s.createdAt,
    updatedAt: Date.now(),
    messageCount: countMessages(s.history),
    ...(s.busy || s.endReason === 'interrupted' ? { interrupted: true } : {}),
    ...(s.pinned ? { pinned: true } : {}),
    ...(s.pourStatus ? { pourStatus: s.pourStatus } : {}),
    ...(s.pitcherRun ? { pitcherRun: s.pitcherRun } : {}),
    ...(s.branchPoint !== undefined ? { branchPoint: s.branchPoint } : {}),
    model,
    history: s.history,
    mode: s.mode,
    plan: s.plan,
    entries: settleReasoning(s.entries.filter((entry) => entry.kind !== 'assistant' || !entry.streaming)).map((entry) => {
      if (entry.kind !== 'tool' || !entry.undoToken) return entry
      const { undoToken: _undoToken, ...stored } = entry
      return stored
    })
  }
}

/** Collapse any reasoning block still marked as streaming (a flag only meaningful
 * while its turn runs). Returns the same array when there is nothing to settle. */
function settleReasoning(entries: TranscriptEntry[]): TranscriptEntry[] {
  if (!entries.some((e) => e.kind === 'reasoning' && e.streaming)) return entries
  return entries.map((e) =>
    e.kind === 'reasoning' && e.streaming ? { kind: 'reasoning', text: e.text } : e
  )
}

/** Hand still-queued influences back to the composer so nothing the user typed is
 * lost when a turn ends (or is stopped) before the agent could apply them. */
function restoreQueued(s: SessionRuntime, ids?: string[], origin?: string, restoreDraft = true, items: QueuedInfluence[] = []): SessionRuntime {
  const back = [...s.queued.filter((q) => !ids || ids.includes(q.id)), ...items.filter((q) => !s.queued.some((old) => old.id === q.id))]
  if (back.length === 0) return s
  const toDraft = restoreDraft ? back.filter((q) => origin === undefined || q.origin === origin) : []
  const text = back
    .filter((q) => toDraft.includes(q))
    .map((q) => q.text)
    .filter(Boolean)
    .join('\n\n')
  return {
    ...s,
    queued: s.queued.filter((q) => !back.includes(q)),
    draft: {
      ...s.draft,
      input: text ? [text, s.draft.input.trim()].filter(Boolean).join('\n\n') : s.draft.input,
      recalledEntryIndex: text ? undefined : s.draft.recalledEntryIndex,
      attachments: [...toDraft.flatMap((q) => q.attachments ?? []), ...s.draft.attachments]
    }
  }
}

/** A broadcast as `clientId` should apply it: a queued message leaves everyone's
 * queue, but goes back only into the composer that typed it. */
export function actionForClient(action: SharedSessionAction, clientId: string): SharedSessionAction {
  return action.type === 'influence_restored' && action.origin !== clientId ? { ...action, keepDraft: true } : action
}

/** Put a message that could not be sent back in front of anything typed since. */
export function returnToDraft(draft: Draft, unsent: Draft): Draft {
  return {
    ...draft,
    input: [unsent.input, draft.input].filter((text) => text.trim()).join('\n\n'),
    attachments: [...unsent.attachments, ...draft.attachments],
    recipeIds: [...new Set([...unsent.recipeIds, ...draft.recipeIds])]
  }
}

function addEntry(s: SessionRuntime, entry: TranscriptEntry): SessionRuntime {
  return { ...s, entries: [...s.entries, entry] }
}

/** Index of the reasoning block still being streamed, or -1. The reply may already
 * be streaming below it, so that preview is looked past. */
function liveReasoningIndex(entries: TranscriptEntry[]): number {
  let index = entries.length - 1
  let entry = entries[index]
  while (entry?.kind === 'assistant' && entry.streaming) entry = entries[--index]
  return entry?.kind === 'reasoning' && entry.streaming ? index : -1
}

/** The turn is over: file what it produced, and clear anything still waiting on
 * it. `keepReplies` is false when the send itself failed, so replies that never
 * completed aren't added to the model's history. */
function endTurn(s: SessionRuntime, onScreen: boolean, keepReplies: boolean, restoreDraft = true): SessionRuntime {
  return restoreQueued({
    ...s,
    entries: settleReasoning(s.entries.filter((e) => e.kind !== 'assistant' || !e.streaming)),
    history: keepReplies ? [...s.history, ...s.collected] : s.history,
    collected: [],
    busy: false,
    turnStartedAt: undefined,
    approvals: [],
    stepLimit: null,
    napkinChoice: null,
    pitcherProposal: null,
    planApproval: null,
    plan: settlePlan(s.plan),
    unseen: !onScreen
  }, undefined, undefined, restoreDraft)
}

/** Apply one event from a session's turn to that session. */
export function recordToolEvent(
  entries: TranscriptEntry[],
  event: Extract<AgentEvent, { type: 'tool_call' | 'tool_result' }>
): TranscriptEntry[] {
  const label = `${event.server} → ${event.tool}`
  const input = typeof event.args === 'string' ? event.args : JSON.stringify(event.args, null, 2)
  if (event.type === 'tool_call') {
    return [...entries, { kind: 'tool', label, detail: '', input, callId: event.callId }]
  }
  let match = -1
  for (let i = entries.length - 1; event.callId && i >= 0; i--) {
    const entry = entries[i]
    if (entry.kind === 'tool' && entry.callId === event.callId && entry.ok === undefined) {
      match = i
      break
    }
  }
  const pending = entries[match]
  const output = event.output ?? event.preview
  const result: TranscriptEntry = {
    kind: 'tool', label,
    detail: event.fileChange?.warning ? `${output}\n${event.fileChange.warning}` : output,
    input: pending?.kind === 'tool' ? pending.input : input,
    ok: event.ok,
    durationMs: event.durationMs,
    ...(event.fileChange?.undoToken ? { undoToken: event.fileChange.undoToken } : {}),
    ...(event.fileChange?.diff ? { fileDiff: event.fileChange.diff } : {}),
    ...(event.fileChange ? { filePath: event.fileChange.path, fileWarning: event.fileChange.warning } : {})
  }
  return match < 0 ? [...entries, result] : entries.map((entry, i) => i === match ? result : entry)
}

export function matchesChatMessage(entry: TranscriptEntry, lowerQuery: string): boolean {
  return (entry?.kind === 'user' || entry?.kind === 'assistant') &&
    typeof entry.text === 'string' && entry.text.toLowerCase().includes(lowerQuery)
}

function applyEvent(s: SessionRuntime, event: AgentEvent, onScreen: boolean, restoreQueued = true): SessionRuntime {
  switch (event.type) {
    case 'assistant_text':
      // An empty reply is never an answer: nothing is shown or kept for it.
      if (!event.text.trim()) return s
      {
        const last = s.entries[s.entries.length - 1]
        const entries = last?.kind === 'assistant' && last.streaming ? s.entries.slice(0, -1) : s.entries
        return {
          ...s,
          entries: [...entries, { kind: 'assistant', text: event.text }],
          collected: [...s.collected, { role: 'assistant', content: event.text }]
        }
      }
    case 'assistant_text_delta': {
      if (!event.text) return s
      const last = s.entries[s.entries.length - 1]
      if (last?.kind === 'assistant' && last.streaming) {
        return {
          ...s,
          entries: [...s.entries.slice(0, -1), { ...last, text: last.text + event.text }]
        }
      }
      return addEntry(s, { kind: 'assistant', text: event.text, streaming: true })
    }
    case 'assistant_text_reset': {
      const last = s.entries[s.entries.length - 1]
      return last?.kind === 'assistant' && last.streaming
        ? { ...s, entries: s.entries.slice(0, -1) }
        : s
    }
    case 'reasoning_delta': {
      // A chunk of live chain-of-thought. Append to the in-progress reasoning
      // block if one is still streaming; otherwise start a fresh one.
      const index = liveReasoningIndex(s.entries)
      const live = s.entries[index]
      if (live?.kind === 'reasoning') {
        return { ...s, entries: [...s.entries.slice(0, index), { ...live, text: live.text + event.text }, ...s.entries.slice(index + 1)] }
      }
      return addEntry(s, { kind: 'reasoning', text: event.text, streaming: true })
    }
    case 'reasoning': {
      // Display-only chain-of-thought, never part of the model-facing history. This
      // is the final text for the turn: it replaces the live-streamed preview
      // (authoritative) and drops `streaming` so the panel collapses to a summary.
      const index = liveReasoningIndex(s.entries)
      if (index >= 0) {
        return { ...s, entries: [...s.entries.slice(0, index), { kind: 'reasoning', text: event.text }, ...s.entries.slice(index + 1)] }
      }
      return addEntry(s, { kind: 'reasoning', text: event.text })
    }
    case 'tool_call':
    case 'tool_result':
      return { ...s, entries: recordToolEvent(s.entries, event) }
    case 'plan_updated':
      // Drives the sticky plan bar above the composer; it updates in place as the
      // model works through the steps. No steps means the plan was cleared.
      return {
        ...s,
        plan:
          event.steps.length > 0
            ? {
                steps: event.steps,
                status: event.status ?? 'running',
                ...(event.summary ? { summary: event.summary } : {})
              }
            : null
      }
    case 'plan_approval_request':
      // The loop stays blocked until the user decides.
      return { ...s, planApproval: { id: event.id, plan: event.plan } }
    case 'napkin_show':
      // Open it on the side panel and leave a reopenable chip in the transcript so
      // it persists with the saved conversation.
      return { ...addEntry(s, { kind: 'napkin', napkin: event.napkin }), napkin: event.napkin }
    case 'napkin_choice_request':
      // The loop stays blocked until the user picks an option.
      return {
        ...s,
        napkinChoice: {
          id: event.id,
          title: event.title,
          prompt: event.prompt,
          choices: event.choices
        }
      }
    case 'pitcher_proposal_request':
      return { ...s, pitcherProposal: { id: event.id, draft: event.draft } }
    case 'context_usage':
      return { ...s, breakdown: event.breakdown }
    case 'tool_approval_request':
      return {
        ...s,
        approvals: [
          ...s.approvals,
          {
            id: event.id,
            server: event.server,
            tool: event.tool,
            args: event.args,
            ...(event.filePreview ? { filePreview: event.filePreview } : {}),
            ...(event.mutationWarning ? { mutationWarning: event.mutationWarning } : {}),
            ...(event.explicit ? { explicit: true } : {})
          }
        ]
      }
    case 'step_limit_request':
      return { ...s, stepLimit: { id: event.id, steps: event.steps } }
    case 'permission_prompts_answered':
      return { ...s, approvals: s.approvals.filter((approval) => approval.explicit), stepLimit: null }
    case 'context_warning': {
      const usable = event.budget ?? event.contextSize - event.reserve
      const text = event.overflow
        ? `Request too large: ~${event.estimatedTokens} tokens exceed the usable ${usable} of ${event.contextSize} (reserving ${event.reserve} for the reply). It was not sent , shorten the chat, disable tools, or raise the context size.`
        : `Heads up: this request is ~${event.estimatedTokens} tokens, close to the usable ${usable}-token limit (context ${event.contextSize}).`
      return addEntry(s, { kind: 'warning', text })
    }
    case 'history_compacted':
      // The agent summarized older messages to reclaim context. Adopt the compacted
      // model-facing history, which already includes everything collected so far
      // this turn. The visual transcript is kept.
      return {
        ...addEntry(s, { kind: 'warning', text: 'Compacted older messages to free up context.' }),
        history: event.messages,
        collected: []
      }
    case 'history_sync':
      // The turn's complete model-facing history, tool calls and results included.
      // It already holds everything collected so far, so none of it is added again.
      return { ...s, history: event.messages, collected: [] }
    case 'influence_applied': {
      // The agent picked up a message sent mid-turn: move it from the queue into
      // the transcript at the point it actually took effect.
      const item = s.queued.find((q) => q.id === event.id)
      if (!item) return s
      return {
        ...addEntry(s, { kind: 'user', text: item.text, attachments: item.attachments }),
        queued: s.queued.filter((q) => q !== item),
        collected: [...s.collected, { role: 'user', content: item.content }]
      }
    }
    case 'completion_interrupted':
      // The cut-short reply is gone; settle its live reasoning preview.
      return { ...s, entries: settleReasoning(s.entries) }
    case 'agent_retry':
      return addEntry(s, {
        kind: 'warning',
        text: `${event.reason} Trying again (${event.attempt}/${event.max}).`
      })
    case 'agent_notice':
      return addEntry(s, { kind: 'warning', text: event.text })
    case 'error':
      return addEntry(s, { kind: 'error', text: event.message })
    case 'done': {
      // An early end is explained at the very end of the turn's transcript, unless
      // the turn's last line is already an error that says why.
      const notice = s.entries.at(-1)?.kind === 'error' ? null : endNotice(event.reason)
      let last = s.entries.length - 1
      while (last >= 0) {
        const entry = s.entries[last]
        if (entry.kind === 'assistant' && !entry.streaming) break
        last--
      }
      const reply = s.entries[last]
      const completed = event.stats && last >= s.turnEntryStart && reply?.kind === 'assistant'
        ? { ...s, entries: s.entries.map((entry, i) => i === last ? { ...reply, stats: event.stats } : entry) }
        : s
      const noted = notice ? addEntry(completed, { kind: 'warning', text: notice }) : completed
      return { ...endTurn(noted, onScreen, true, restoreQueued), endReason: event.reason ?? null }
    }
    case 'audio':
      // Spoken replies are played by the UI, for the session on screen only.
      return s
  }
}

export type SharedSessionAction =
  /** An event from a session's running turn. Unknown sessions are ignored. */
  | { type: 'event'; sessionId: string; event: AgentEvent; restoreQueued?: boolean }
  /** The user sent a message: add it and start the turn. */
  | { type: 'turn_started'; sessionId: string; message: ChatMessage; entry: TranscriptEntry; options?: { mode?: AgentMode; permissionMode?: PermissionMode; plan?: SavedPlan | null }; clearDraft?: boolean; startedAt?: number }
  /** The send itself failed (the turn never reported back). */
  | { type: 'turn_failed'; sessionId: string; message: string; restoreQueued?: boolean }
  /** The user typed a message into the running turn. */
  | { type: 'influence_queued'; sessionId: string; item: QueuedInfluence; clearDraft?: boolean }
  /** Hand queued messages (all, or just `ids`) back to the composer. */
  | { type: 'influence_restored'; sessionId: string; ids?: string[]; origin?: string; items?: QueuedInfluence[]; keepDraft?: boolean }
  /** Start a fresh, empty session and put it on screen. */
  | { type: 'create'; sessionId: string; activate?: boolean }
  /** Put a saved conversation on screen, unless it is already live. */
  | { type: 'open'; session: StoredSession; activate?: boolean }
  /** Drop a session. If it was on screen, `fallbackId` starts fresh in its place. */
  | { type: 'remove'; sessionId: string; fallbackId: string }
  /** Drop every session and start one fresh. */
  | { type: 'reset'; sessionId: string }
  /** The model suggested a title (kept only if the session has none yet). */
  | { type: 'title'; sessionId: string; title: string; force?: boolean }
  | { type: 'pin'; sessionId: string; pinned: boolean }
  | { type: 'patch'; sessionId: string; patch: SessionPatch }
  | { type: 'permission_mode_lock'; mode: PermissionMode | null }
  | { type: 'add_entry'; sessionId: string; entry: TranscriptEntry }
  | { type: 'prompt_answered'; sessionId: string; kind: 'approval' | 'limit' | 'plan' | 'napkin' | 'pitcher'; id: string; choice?: string; mode?: RunMode | null }
  | { type: 'compacted'; sessionId: string; history: ChatMessage[]; note?: string }
  | { type: 'save_error'; sessionId: string; error?: string }

export type SessionsAction =
  | SharedSessionAction
  | { type: 'snapshot'; activeId: string; sessions: SessionRuntime[]; permissionModeLock?: PermissionMode | null }
  | { type: 'recall_message'; sessionId: string; direction: 'older' | 'newer' }
  /** Put a session on screen. */
  | { type: 'activate'; sessionId: string }
  /** Small changes to one session (composer draft, panels, a notice). */
  | { type: 'update'; sessionId: string; update: (s: SessionRuntime) => SessionRuntime }
  /** The same small change to every session. */
  | { type: 'update_all'; update: (s: SessionRuntime) => SessionRuntime }

/** Store `next`, bumping its revision when the saved content changed. */
function commit(state: SessionsState, next: SessionRuntime): SessionsState {
  const prev = state.byId[next.id]
  if (prev === next) return state
  const saved =
    prev !== undefined &&
    (next.entries !== prev.entries ||
      next.history !== prev.history ||
      next.title !== prev.title ||
      next.mode !== prev.mode ||
      next.plan !== prev.plan)
  const runtime = saved ? { ...next, revision: prev.revision + 1 } : next
  return { ...state, byId: { ...state.byId, [next.id]: runtime } }
}

export function reduceSessions(state: SessionsState, action: SessionsAction): SessionsState {
  switch (action.type) {
    case 'snapshot':
      return {
        activeId: action.activeId,
        permissionModeLock: action.permissionModeLock,
        byId: Object.fromEntries(action.sessions.map((s) => [s.id, {
          ...s,
          draft: state.byId[s.id]?.draft ?? s.draft,
          napkin: state.byId[s.id]?.napkin ?? s.napkin
        }]))
      }
    case 'event': {
      const s = state.byId[action.sessionId]
      if (!s) return state
      const next = applyEvent(s, action.event, action.sessionId === state.activeId, action.restoreQueued !== false)
      return commit(state, next)
    }
    case 'recall_message': {
      const s = state.byId[action.sessionId]
      if (!s || s.busy) return state
      const { input, recalledEntryIndex } = s.draft
      const older = action.direction === 'older'
      if (recalledEntryIndex === undefined && (input || !older)) return state

      const step = older ? -1 : 1
      for (let i = (recalledEntryIndex ?? s.entries.length) + step; i >= 0 && i < s.entries.length; i += step) {
        const entry = s.entries[i]
        if (entry.kind === 'user' && entry.text.trim()) {
          return commit(state, {
            ...s,
            draft: { ...s.draft, input: entry.text, recalledEntryIndex: i }
          })
        }
      }
      // Going forward past the newest message returns to the empty composer.
      if (older) return state
      return commit(state, {
        ...s,
        draft: { ...s.draft, input: '', recalledEntryIndex: undefined }
      })
    }
    case 'turn_started': {
      const s = state.byId[action.sessionId]
      if (!s) return state
      return commit(state, {
        ...s,
        ...(action.options?.mode ? { mode: action.options.mode } : {}),
        ...(action.options?.permissionMode ? { permissionMode: action.options.permissionMode } : {}),
        history: [...s.history, action.message],
        entries: [...s.entries, action.entry],
        turnEntryStart: s.entries.length,
        busy: true,
        ...(action.startedAt !== undefined ? { turnStartedAt: action.startedAt } : {}),
        collected: [],
        // A finished plan is done with; an unfinished one stays with the chat.
        plan: action.options && 'plan' in action.options ? action.options.plan ?? null
          : s.plan && s.plan.status !== 'done' ? s.plan : null,
        endReason: null,
        unseen: false,
        draft: action.clearDraft === false ? s.draft : { input: '', attachments: [], recipeIds: [] }
      })
    }
    case 'turn_failed': {
      const s = state.byId[action.sessionId]
      if (!s) return state
      const failed = addEntry(s, { kind: 'error', text: action.message })
      return commit(state, endTurn(failed, action.sessionId === state.activeId, false, action.restoreQueued !== false))
    }
    case 'influence_queued': {
      const s = state.byId[action.sessionId]
      if (!s) return state
      return commit(state, {
        ...s,
        queued: [...s.queued, action.item],
        draft: action.clearDraft === false ? s.draft
          : { ...s.draft, input: '', attachments: [], recalledEntryIndex: undefined }
      })
    }
    case 'influence_restored': {
      const s = state.byId[action.sessionId]
      return s ? commit(state, restoreQueued(s, action.ids, action.origin, !action.keepDraft, action.items)) : state
    }
    case 'activate': {
      const s = state.byId[action.sessionId]
      if (!s || (state.activeId === action.sessionId && !s.unseen)) return state
      return commit({ ...state, activeId: action.sessionId }, { ...s, unseen: false })
    }
    case 'create':
      if (state.byId[action.sessionId]) {
        return action.activate === false ? state
          : reduceSessions(state, { type: 'activate', sessionId: action.sessionId })
      }
      return {
        ...state,
        activeId: action.activate === false ? state.activeId : action.sessionId,
        byId: { ...state.byId, [action.sessionId]: withDefaultPermissions(createRuntime(action.sessionId), state.permissionModeLock) }
      }
    case 'open': {
      const { id } = action.session
      if (state.byId[id]) return action.activate === false ? state
        : reduceSessions(state, { type: 'activate', sessionId: id })
      return {
        ...state,
        activeId: action.activate === false ? state.activeId : id,
        byId: { ...state.byId, [id]: withDefaultPermissions(runtimeFromStored(action.session), state.permissionModeLock) }
      }
    }
    case 'remove': {
      if (!state.byId[action.sessionId]) return state
      const byId = { ...state.byId }
      delete byId[action.sessionId]
      if (state.activeId !== action.sessionId) return { ...state, byId }
      return {
        ...state,
        activeId: action.fallbackId,
        byId: { ...byId, [action.fallbackId]: withDefaultPermissions(createRuntime(action.fallbackId), state.permissionModeLock) }
      }
    }
    case 'reset':
      return initSessions(action.sessionId, state.permissionModeLock)
    case 'permission_mode_lock':
      return {
        ...state,
        permissionModeLock: action.mode,
        byId: Object.fromEntries(Object.values(state.byId).map((s) => [s.id, withDefaultPermissions(s, action.mode)]))
      }
    case 'title': {
      const s = state.byId[action.sessionId]
      if (!s || (s.title && !action.force) || !action.title) return state
      return commit(state, { ...s, title: action.title })
    }
    case 'pin': {
      const s = state.byId[action.sessionId]
      return s ? commit(state, { ...s, pinned: action.pinned }) : state
    }
    case 'patch': {
      const s = state.byId[action.sessionId]
      if (!s) return state
      return commit(state, { ...s, ...action.patch })
    }
    case 'add_entry': {
      const s = state.byId[action.sessionId]
      return s ? commit(state, addEntry(s, action.entry)) : state
    }
    case 'prompt_answered': {
      const s = state.byId[action.sessionId]
      if (!s) return state
      switch (action.kind) {
        case 'approval':
          return commit(state, { ...s, approvals: s.approvals.filter((p) => p.id !== action.id) })
        case 'limit':
          return s.stepLimit?.id === action.id ? commit(state, { ...s, stepLimit: null }) : state
        case 'plan':
          return s.planApproval?.id === action.id
            ? commit(state, { ...s, planApproval: null, ...(action.mode ? { mode: action.mode } : {}) }) : state
        case 'napkin': {
          if (s.napkinChoice?.id !== action.id) return state
          const picked = s.napkinChoice.choices.find((c) => c.id === action.choice)
          return commit(state, {
            ...s, napkinChoice: null,
            ...(action.choice ? { entries: [...s.entries, { kind: 'user', text: picked?.label ?? action.choice }] } : {})
          })
        }
        case 'pitcher':
          return s.pitcherProposal?.id === action.id ? commit(state, { ...s, pitcherProposal: null }) : state
      }
    }
    case 'compacted': {
      const s = state.byId[action.sessionId]
      return s ? commit(state, {
        ...s, history: action.history,
        ...(action.note ? { entries: [...s.entries, { kind: 'warning', text: action.note }] } : {})
      }) : state
    }
    case 'save_error': {
      const s = state.byId[action.sessionId]
      return s && s.saveError !== action.error ? commit(state, { ...s, saveError: action.error }) : state
    }
    case 'update': {
      const s = state.byId[action.sessionId]
      return s ? commit(state, action.update(s)) : state
    }
    case 'update_all': {
      let next = state
      for (const s of Object.values(state.byId)) next = commit(next, action.update(s))
      return next
    }
  }
}
