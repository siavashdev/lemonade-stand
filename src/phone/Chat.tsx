import { useEffect, useReducer, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { AgentMode, MessageAttachment, Napkin, Recipe, SessionSummary } from '@shared/types'
import type { DownloadAction, ModelAction, RemoteModels, RemotePitchers, RemoteStatus } from '@shared/remote'
import type { SessionBroadcast, SessionCommand, SessionSnapshot } from '@shared/session-protocol'
import { CONTINUABLE_REASONS, CONTINUE_INTERRUPTED_MESSAGE, CONTINUE_MESSAGE } from '@shared/end-reasons'
import { actionForClient, initSessions, needsInput, reduceSessions, returnToDraft, sessionStatus, type Draft, type QueuedInfluence, type SessionRuntime } from '@shared/sessions'
import { followsOutput } from '../renderer/follow-output'
import {
  ArrowsPointingInIcon, ArrowUpIcon, BookOpenIcon, CameraIcon, ChevronRightIcon, CompassIcon, CpuChipIcon,
  MicrophoneIcon, MonogramIcon, PencilSquareIcon, ShieldCheckIcon, StopIcon, XMarkIcon
} from '../renderer/icons'
import { PlanSteps } from '../ui/transcript'
import { NapkinContent } from '../ui/napkin'
import { BrandLogo } from '../ui/logo'
import { blobToWavBytes, bytesToBase64 } from '../ui/audio'
import { ApiError, command, get, onUnreachable, post, recipes, snapshot, status } from './api'
import { notify, requestAlerts, sound, wakeScreen } from './alerts'
import { TabBar, TopBar, useKeyboardHeight, type Tab } from './chrome'
import { modelName, ModelsView } from './models'
import { useTheme } from './theme'
import { ChatsView, PhoneEntry, PitchersView, Prompts, SettingsView, StatusView, type ChatItem } from './views'

const NEW_CHAT = 'phoneNewChat'
// The computer pings every 15 seconds, so this is two missed.
const SILENCE_MS = 35_000
const isBlank = (s: SessionRuntime): boolean => !s.busy && !s.history.length && !s.entries.length

export function Chat(): JSX.Element {
  const [store, dispatch] = useReducer(reduceSessions, undefined, () => initSessions('phone-initial'))
  const [history, setHistory] = useState<SessionSummary[]>([])
  const [tab, setTab] = useState<Tab>('chat')
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const [recipeList, setRecipeList] = useState<Pick<Recipe, 'id' | 'name' | 'description'>[]>([])
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null)
  const [showNapkin, setShowNapkin] = useState<Napkin | null>(null)
  const [query, setQuery] = useState('')
  const [, setTick] = useState(0)
  const [away, setAway] = useState<string[]>([])
  const [notice, setNotice] = useState('')
  const [soundOn, setSoundOn] = useState(localStorage.getItem('phoneSound') === 'true')
  const soundRef = useRef(soundOn)
  const [keepScreen, setKeepScreen] = useState(localStorage.getItem('phoneWake') === 'true')
  const [pitchers, setPitchers] = useState<RemotePitchers>({ pitchers: [], runningIds: [] })
  const [models, setModels] = useState<RemoteModels | null>(null)
  const [modelsFrom, setModelsFrom] = useState<Tab>('chat')
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const recorder = useRef<MediaRecorder | null>(null)
  const chunks = useRef<Blob[]>([])
  const wake = useRef<WakeLockSentinel | undefined>(undefined)
  const activeId = useRef(store.activeId)
  const clientId = useRef('')
  const sequence = useRef(-1)
  const claimed = useRef(new Set<string>())
  const transcript = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const lastTop = useRef(0)
  const theme = useTheme()
  const keyboard = useKeyboardHeight()
  const storeRef = useRef(store)
  const lastHeard = useRef(0)
  const retryNow = useRef<() => void>(() => {})
  const active = store.byId[store.activeId]
  const sessionId = store.activeId
  // Read only until the computer has been reached, and again whenever it is lost.
  const locked = offline || sessionId === 'phone-initial'
  storeRef.current = store
  activeId.current = sessionId
  soundRef.current = soundOn

  function applySnapshot(value: SessionSnapshot): void {
    if (value.sequence < sequence.current) return
    clientId.current = value.clientId
    sequence.current = value.sequence
    dispatch({ type: 'snapshot', activeId: value.activeId, sessions: value.sessions, permissionModeLock: value.permissionModeLock })
    setHistory(value.history)
    for (const [id, items] of Object.entries(value.returned)) {
      const fresh = items.filter((item) => !claimed.current.has(item.id))
      if (!fresh.length) continue
      fresh.forEach((item) => claimed.current.add(item.id))
      dispatch({ type: 'influence_restored', sessionId: id, ids: fresh.map((item) => item.id), items: fresh, origin: value.clientId })
      void command({ type: 'claim_returned', sessionId: id, ids: fresh.map((item) => item.id) }).catch((e) => setError(String(e)))
    }
  }

  function apply(update: SessionBroadcast): void {
    if (update.sequence <= sequence.current) return
    sequence.current = update.sequence
    if (update.history) setHistory(update.history)
    if (!update.action) return
    if (update.action.type === 'event') {
      const event = update.action.event
      const id = update.action.sessionId
      const important = event.type === 'done' && event.reason !== 'aborted' ||
        ['tool_approval_request', 'step_limit_request', 'napkin_choice_request', 'plan_approval_request', 'pitcher_proposal_request'].includes(event.type)
      if (important && (document.hidden || id !== activeId.current)) {
        setAway((ids) => ids.includes(id) ? ids : [...ids, id])
        const title = event.type === 'done' ? 'A task finished' : 'A chat needs you'
        setNotice(title)
        if (soundRef.current) { try { sound() } catch (e) { setError(String(e)) } }
        if (document.hidden) void notify('Lemonade Stand', title).catch((e) => setError(String(e)))
      }
    }
    if (update.action.type === 'influence_restored' && update.action.origin === clientId.current) {
      const ids = (update.action.ids ?? []).filter((id) => !claimed.current.has(id))
      if (!ids.length) return
      ids.forEach((id) => claimed.current.add(id))
      dispatch({ ...update.action, ids })
      void command({ type: 'claim_returned', sessionId: update.action.sessionId, ids }).catch((e) => setError(String(e)))
    } else dispatch(actionForClient(update.action, clientId.current))
  }

  useEffect(() => {
    let stream: EventSource | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let live = true
    let connecting = false
    const heard = (): void => { lastHeard.current = Date.now() }
    function disconnect(delay = 2000): void {
      if (!live) return
      stream?.close()
      stream = undefined
      setOffline(true)
      clearTimeout(retry)
      retry = setTimeout(connect, delay)
    }
    function connect(): void {
      if (connecting || !live) return
      connecting = true
      clearTimeout(retry)
      void snapshot().then((value) => {
        if (!live) return
        // The app opens on a new chat.
        if (activeId.current === 'phone-initial') {
          applySnapshot(value)
          openNewChat(value.sessions)
        } else void resume(value).catch(report)
        heard()
        stream?.close()
        const source = new EventSource(`/api/events?after=${value.sequence}`)
        stream = source
        source.onopen = () => {
          heard()
          setOffline(false)
          void recipes().then(setRecipeList).catch(report)
        }
        // Reconnecting here, not in the browser, so every return fetches a fresh snapshot.
        source.onerror = () => { if (stream === source) disconnect() }
        source.onmessage = (event) => { heard(); try { apply(JSON.parse(event.data) as SessionBroadcast) } catch (e) { setError(String(e)) } }
        source.addEventListener('ping', heard)
        source.addEventListener('snapshot', (event) => {
          heard()
          // Sent only when this phone's cursor is no good, so it replaces what is here.
          try { sequence.current = -1; applySnapshot(JSON.parse((event as MessageEvent).data) as SessionSnapshot) } catch (e) { setError(String(e)) }
        })
      }).catch((e) => {
        // Revoked or expired: reloading shows the pairing screen.
        if (e instanceof ApiError && e.status === 401) location.assign('/')
        else disconnect()
      }).finally(() => { connecting = false })
    }
    const lost = (): void => disconnect()
    // A sleeping computer or a silent Wi-Fi drop raises no error on the stream.
    let ticked = Date.now()
    const watchdog = setInterval(() => {
      // Phones freeze background pages: after that, ask again before calling it lost.
      const frozen = Date.now() - ticked > 15_000
      ticked = Date.now()
      if (!stream || Date.now() - lastHeard.current <= SILENCE_MS) return
      if (frozen) connect()
      else disconnect(0)
    }, 5000)
    window.addEventListener('offline', lost)
    window.addEventListener('online', connect)
    onUnreachable(lost)
    retryNow.current = connect
    connect()
    return () => {
      live = false
      clearTimeout(retry)
      clearInterval(watchdog)
      window.removeEventListener('offline', lost)
      window.removeEventListener('online', connect)
      onUnreachable(() => {})
      stream?.close()
    }
  }, [])

  useEffect(() => {
    if (tab !== 'status' || offline) return
    const refresh = (): void => { void status().then(setRemoteStatus).catch(report) }
    refresh()
    const timer = setInterval(refresh, 3000)
    return () => clearInterval(timer)
  }, [tab, offline])

  useEffect(() => {
    if (tab !== 'pitchers' || offline) return
    const refresh = (): void => { void get<RemotePitchers>('/api/pitchers').then(setPitchers).catch(report) }
    refresh()
    const timer = setInterval(refresh, 3000)
    return () => clearInterval(timer)
  }, [tab, offline])

  const changingModel = !!models?.changing

  // The desktop can change the model too, so look again while it is on screen.
  useEffect(() => {
    if (offline || (tab !== 'models' && tab !== 'chat')) return
    const refresh = (): void => { void get<RemoteModels>('/api/models').then(setModels).catch(report) }
    refresh()
    const timer = setInterval(refresh, tab === 'models' || changingModel ? 2500 : 10_000)
    return () => clearInterval(timer)
  }, [tab, offline, changingModel])

  function openModels(): void {
    setModelsFrom(tab)
    setTab('models')
  }

  function changeModel(action: ModelAction | DownloadAction, id: string, question?: string): void {
    if (question && !confirm(question)) return
    void post<{ ok: boolean; error?: string }>(`/api/models/${action}`, { id }).then(async (result) => {
      if (!result.ok) setError(result.error ?? 'The model could not be changed.')
      setModels(await get<RemoteModels>('/api/models'))
    }).catch(report)
  }

  useEffect(() => {
    const visible = (): void => {
      if (document.hidden) { void wake.current?.release(); wake.current = undefined; return }
      if (keepScreen) void wakeScreen().then((value) => { wake.current = value }).catch((e) => setError(String(e)))
    }
    document.addEventListener('visibilitychange', visible)
    return () => document.removeEventListener('visibilitychange', visible)
  }, [keepScreen])

  useEffect(() => {
    if (!active.busy) return
    const timer = setInterval(() => setTick((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [active.busy])

  // Follow new output, as the desktop does, until the user scrolls up.
  useEffect(() => { following.current = true }, [sessionId, tab])

  useEffect(() => {
    const el = transcript.current
    if (el && following.current) el.scrollTop = el.scrollHeight
  }, [active, tab])

  function send(value: SessionCommand): Promise<boolean> {
    return command(value).then((r) => { if (!r.ok && r.message) setError(r.message); return r.ok })
      .catch((e) => { setError(String(e)); return false })
  }

  function changeDraft(change: (draft: Draft) => Draft, id = sessionId): void {
    dispatch({ type: 'update', sessionId: id, update: (s) => ({ ...s, draft: change(s.draft) }) })
  }

  function restore(id: string, unsent: Draft): void {
    changeDraft((draft) => returnToDraft(draft, unsent), id)
  }

  function select(id: string): void {
    if (store.byId[id]) {
      dispatch({ type: 'activate', sessionId: id })
      if (!locked) send({ type: 'select', sessionId: id })
    } else {
      if (locked) return
      void send({ type: 'open', sessionId: id }).then(async (ok) => {
        if (!ok) return
        applySnapshot(await snapshot())
        // The snapshot is skipped when newer updates have already arrived.
        dispatch({ type: 'activate', sessionId: id })
      }).catch(report)
    }
    setTab('chat')
  }

  function report(error: unknown): void {
    // The offline banner already says the computer is out of reach.
    if (!(error instanceof ApiError) || error.status) setError(String(error))
  }

  /** After an outage: stay on the chat being read, with anything typed into it. */
  async function resume(value: SessionSnapshot): Promise<void> {
    const before = storeRef.current.byId[activeId.current]
    applySnapshot(value)
    const id = before.id
    if (value.sessions.some((s) => s.id === id)) {
      dispatch({ type: 'activate', sessionId: id })
      await command({ type: 'select', sessionId: id })
      return
    }
    // The computer restarted: reopen the chat from History, or remake an unsent one.
    const saved = value.history.some((h) => h.id === id)
    if (!saved && !isBlank(before)) return
    const result = await command({ type: saved ? 'open' : 'create', sessionId: id })
    if (!result.ok) return
    if (saved) applySnapshot(await snapshot())
    else dispatch({ type: 'create', sessionId: id })
    dispatch({ type: 'activate', sessionId: id })
    changeDraft(() => before.draft, id)
  }

  function create(id: string): void {
    dispatch({ type: 'create', sessionId: id })
    send({ type: 'create', sessionId: id })
  }

  /** The empty chat this phone already made, or a new one, so reopening the app
   * doesn't pile up blank chats on the computer. */
  function openNewChat(sessions: SessionRuntime[]): void {
    const saved = localStorage.getItem(NEW_CHAT)
    const id = saved && sessions.some((s) => s.id === saved && isBlank(s)) ? saved : crypto.randomUUID()
    localStorage.setItem(NEW_CHAT, id)
    create(id)
  }

  function newChat(): void {
    openNewChat(Object.values(store.byId))
    setTab('chat')
  }

  function sendText(text = active.draft.input.trim()): void {
    if (!text && active.draft.attachments.length === 0) return
    const unsent = active.draft
    const input = { text, attachments: unsent.attachments, recipeIds: unsent.recipeIds }
    changeDraft(() => ({ input: '', attachments: [], recipeIds: [] }))
    following.current = true
    void send({ type: 'send', sessionId, input }).then((ok) => { if (!ok) restore(sessionId, unsent) })
  }

  function influence(mode: QueuedInfluence['mode']): void {
    const text = active.draft.input.trim()
    if (!text && active.draft.attachments.length === 0) return
    const unsent = { ...active.draft, recipeIds: [] }
    const item: QueuedInfluence = { id: crypto.randomUUID(), text, content: text, attachments: active.draft.attachments, mode }
    changeDraft((draft) => ({ ...draft, input: '', attachments: [] }))
    void command({ type: 'influence', sessionId, item }).then((r) => {
      // A rejection with a reason was not handed back by the computer.
      if (!r.ok && r.message) { setError(r.message); restore(sessionId, unsent) }
    }).catch((e) => { setError(String(e)); restore(sessionId, unsent) })
  }

  async function photo(file: File): Promise<void> {
    if (!/^image\/(jpeg|png|webp|gif|heic|heif|avif)$/.test(file.type)) { setError('Choose a photo image.'); return }
    if (file.size > 15 * 1024 * 1024) { setError('Choose a photo smaller than 15 MB.'); return }
    try {
      const data = await downscale(file)
      const attachment: MessageAttachment = { name: file.name, kind: 'image', dataUrl: data, mimeType: data.startsWith('data:image/png') ? 'image/png' : 'image/jpeg', size: Math.round(data.length * .75) }
      changeDraft((draft) => ({ ...draft, attachments: [...draft.attachments, attachment] }))
    } catch (e) { setError(String(e)) }
  }

  async function toggleWake(): Promise<void> {
    const next = !keepScreen
    setKeepScreen(next)
    localStorage.setItem('phoneWake', String(next))
    try {
      if (next) wake.current = await wakeScreen()
      else { await wake.current?.release(); wake.current = undefined }
    } catch (e) { setError(String(e)) }
  }

  async function toggleSound(): Promise<void> {
    const next = !soundOn
    setSoundOn(next)
    localStorage.setItem('phoneSound', String(next))
    if (next) { try { sound() } catch (e) { setError(String(e)) } }
  }

  async function microphone(): Promise<void> {
    if (transcribing) { void post('/api/transcribe/cancel').catch((e) => setError(String(e))); return }
    if (recording) { recorder.current?.stop(); setRecording(false); return }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const rec = new MediaRecorder(stream)
      recorder.current = rec
      chunks.current = []
      rec.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data) }
      rec.onstop = () => {
        stream.getTracks().forEach((track) => track.stop())
        recorder.current = null
        const blob = new Blob(chunks.current, { type: chunks.current[0]?.type || 'audio/webm' })
        if (!blob.size) return
        setTranscribing(true)
        void blobToWavBytes(blob).then((wav) => post<{ text: string }>('/api/transcribe', { audio: bytesToBase64(wav), mime: 'audio/wav' }))
          .then(({ text }) => { if (text) changeDraft((draft) => ({ ...draft, input: [draft.input, text.trim()].filter(Boolean).join(' ') })) })
          .catch((e) => setError(String(e))).finally(() => setTranscribing(false))
      }
      rec.start()
      setRecording(true)
    } catch (e) { setError(String(e)) }
  }

  const list: ChatItem[] = [...history.map((s) => ({ id: s.id, title: s.title, status: store.byId[s.id] ? sessionStatus(store.byId[s.id]) : 'idle' as const, onPhone: !!store.byId[s.id] })),
    ...Object.values(store.byId).filter((s) => s.id !== 'phone-initial' && (s.busy || s.history.length || s.entries.length) && !history.some((h) => h.id === s.id))
      .map((s) => ({ id: s.id, title: s.title || 'New conversation', status: sessionStatus(s), onPhone: true }))]
    .filter((item) => item.title.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => priority(a.status) - priority(b.status))
  const waiting = Object.values(store.byId).filter((s) => needsInput(s) || s.unseen).length
  const { input, attachments, recipeIds } = active.draft
  const desktopOnly = store.permissionModeLock === 'allow-all'
  const canContinue = !active.busy && !input.trim() && !attachments.length && !!active.endReason && CONTINUABLE_REASONS.includes(active.endReason)
  const activeModel = models?.models.find((m) => m.active)
  // Speech is Lemonade's.
  const voice = (models?.server ?? 'lemonade') === 'lemonade'

  return <main className={`phone-app phone-chat-app ${tab === 'chat' ? 'in-chat' : ''} ${keyboard ? 'typing' : ''}`} style={keyboard ? { height: keyboard } : undefined}>
    <TopBar offline={offline} />
    {error && !offline && <div className="phone-banner phone-error" role="alert"><span>{error}</span><button type="button" className="help-btn" onClick={() => setError('')}>Dismiss</button></div>}
    {(notice || away.length > 0) && <div className="phone-banner">
      <span>{away.length ? `While you were away: ${away.length} chat${away.length === 1 ? '' : 's'} changed.` : notice}</span>
      <button type="button" className="help-btn" onClick={() => { if (away[0]) select(away[0]); setAway([]); setNotice('') }}>View</button>
    </div>}
    {offline && <div className="phone-banner phone-lost" role="status">
      <i className="phone-spinner" />
      <span>Can’t reach your computer<small>{lastHeard.current
        ? `Read only · last updated ${new Date(lastHeard.current).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
        : 'Retrying…'}</small></span>
      <button type="button" className="help-btn" onClick={() => retryNow.current()}>Retry</button>
    </div>}

    {tab === 'chats' && <ChatsView chats={list} locked={locked} query={query} onQuery={setQuery} onOpen={select} />}

    {tab === 'chat' && <section className="phone-chat">
      <div className="phone-chat-head">
        <button type="button" className="phone-icon-btn phone-back" aria-label="Back to chats" onClick={() => setTab('chats')}><ChevronRightIcon /></button>
        <strong>{active.title || 'New conversation'}</strong>
        <button type="button" className="phone-icon-btn" aria-label="Rename" disabled={locked} onClick={() => { const title = prompt('Rename chat', active.title); if (title) send({ type: 'rename', sessionId, title }) }}><PencilSquareIcon /></button>
        <button type="button" className="phone-icon-btn" aria-label="Compact" title="Free up context" disabled={locked || active.busy} onClick={() => send({ type: 'compact', sessionId })}><ArrowsPointingInIcon /></button>
      </div>
      {active.plan && <details className="phone-plan"><summary>Plan · {active.plan.steps.filter((s) => s.status === 'completed').length}/{active.plan.steps.length}</summary><PlanSteps steps={active.plan.steps} /></details>}
      {active.saveError && <div className="phone-banner phone-error"><span>Could not save: {active.saveError}</span><button type="button" className="help-btn" disabled={locked} onClick={() => send({ type: 'retry_save', sessionId })}>Retry</button></div>}
      <div className="phone-transcript" ref={transcript} onScroll={(e) => {
        const el = e.currentTarget
        following.current = followsOutput(following.current, lastTop.current, el)
        lastTop.current = el.scrollTop
      }}>
        {active.entries.length === 0 && !active.busy && <div className="phone-empty"><BrandLogo /><h2>What can I do for you?</h2></div>}
        {active.entries.map((entry, i) => <PhoneEntry key={i} entry={entry} locked={locked} onNapkin={setShowNapkin} />)}
        {active.busy && <p className="phone-working"><MonogramIcon className="thinking-mark" />Working{active.turnStartedAt ? ` · ${Math.max(0, Math.floor((Date.now() - active.turnStartedAt) / 1000))}s` : ''}</p>}
      </div>
      <Prompts active={active} locked={locked} send={send} />
      {canContinue && <button type="button" className="continue-chip phone-continue" disabled={locked || desktopOnly}
        onClick={() => sendText(active.endReason === 'interrupted' ? CONTINUE_INTERRUPTED_MESSAGE : CONTINUE_MESSAGE)}>Continue</button>}
      {active.queued.length > 0 && <ul className="phone-queued">{active.queued.map((q) => <li key={q.id}><small>Queued</small><span>{q.text || 'Attachment'}</span></li>)}</ul>}

      {/* One row, so a short screen keeps room for the conversation. */}
      {active.busy && !locked && !desktopOnly && (input.trim() || attachments.length > 0) ? <div className="phone-pills">
        <button type="button" className="phone-pill-btn" onClick={() => influence('step')}>After this step</button>
        <button type="button" className="phone-pill-btn" onClick={() => influence('followup')}>Queue until done</button>
        <button type="button" className="phone-pill-btn" onClick={() => influence('interrupt')}>Interrupt</button>
      </div> : <div className="phone-pills">
        <label className="phone-pill-btn"><CompassIcon />
          <select aria-label="Mode" disabled={locked || active.busy} value={active.mode} onChange={(e) => send({ type: 'patch', sessionId, patch: { mode: e.target.value as AgentMode } })}>
            <option value="check-in">Check in</option><option value="plan">Plan first</option><option value="hands-free">Hands-free</option>
          </select>
        </label>
        <label className="phone-pill-btn"><ShieldCheckIcon />
          <select aria-label="Permissions" disabled={locked || !!store.permissionModeLock} value={active.permissionMode} onChange={(e) => send({ type: 'patch', sessionId, patch: { permissionMode: e.target.value === 'ask-per-tool' ? 'ask-per-tool' : 'manual' } })}>
            <option value="manual">Manual</option><option value="ask-per-tool">Ask once per tool</option>
            {active.permissionMode === 'allow-all' && <option value="allow-all" disabled>Allow all (computer)</option>}
          </select>
        </label>
        <button type="button" className="phone-pill-btn phone-model-btn" onClick={openModels}><CpuChipIcon />
          <span>{models?.changing ? (models.changing.action === 'load' ? 'Loading…' : 'Unloading…') : activeModel ? modelName(activeModel.id) : 'Model'}</span>
        </button>
      </div>}

      {offline && (input.trim() || attachments.length > 0) && <p className="phone-muted phone-draft-note">Your draft stays here. Send it once reconnected.</p>}
      {!offline && desktopOnly && <p className="phone-muted phone-draft-note">Allow all is locked on the computer. Send messages from the computer or change the lock there.</p>}
      <div className="phone-composer">
        {(attachments.length > 0 || recipeIds.length > 0) && <div className="phone-chips">
          {attachments.map((a, i) => <span key={i} className="attachment">
            {a.dataUrl && <img className="attachment-thumb" src={a.dataUrl} alt="" />}<span className="attachment-name">{a.name}</span>
            <button type="button" className="attachment-remove" aria-label={`Remove ${a.name}`} onClick={() => changeDraft((draft) => ({ ...draft, attachments: draft.attachments.filter((_, index) => index !== i) }))}><XMarkIcon /></button>
          </span>)}
          {recipeIds.map((id) => {
            const name = recipeList.find((r) => r.id === id)?.name ?? 'Recipe'
            return <span key={id} className="attachment"><BookOpenIcon /><span className="attachment-name">{name}</span>
              <button type="button" className="attachment-remove" aria-label={`Remove ${name}`} onClick={() => changeDraft((draft) => ({ ...draft, recipeIds: draft.recipeIds.filter((other) => other !== id) }))}><XMarkIcon /></button>
            </span>
          })}
        </div>}
        <textarea rows={2} disabled={sessionId === 'phone-initial'} value={input} onChange={(e) => changeDraft((draft) => ({ ...draft, input: e.target.value }))} placeholder={sessionId === 'phone-initial' ? 'Connecting…' : active.busy ? 'Influence the agent…' : 'What do you need help with?'} />
        <div className="phone-composer-bar">
          <label className="phone-icon-btn" title="Photo"><CameraIcon /><span className="phone-sr">Photo</span>
            <input type="file" accept="image/*" capture="environment" onChange={(e) => { const file = e.target.files?.[0]; if (file) void photo(file); e.target.value = '' }} />
          </label>
          {recipeList.length > 0 && <label className="phone-icon-btn" title="Recipe"><BookOpenIcon />
            <select aria-label="Recipe" disabled={locked} value="" onChange={(e) => { const id = e.target.value; if (id) changeDraft((draft) => ({ ...draft, recipeIds: draft.recipeIds.includes(id) ? draft.recipeIds : [...draft.recipeIds, id] })) }}>
              <option value="">Choose a recipe</option>{recipeList.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </label>}
          <span className="phone-muted phone-composer-note">{recording ? 'Listening…' : transcribing ? 'Transcribing…' : ''}</span>
          {voice && <button type="button" className={`phone-icon-btn ${recording ? 'recording' : ''}`} disabled={locked && !recording} aria-label={recording ? 'Stop recording' : transcribing ? 'Cancel voice' : 'Voice'} onClick={() => void microphone()}>
            {transcribing ? <XMarkIcon /> : <MicrophoneIcon />}
          </button>}
          {active.busy
            ? <button type="button" className="phone-send stop" aria-label="Stop" disabled={locked} onClick={() => send({ type: 'cancel', sessionId })}><StopIcon /></button>
            : <button type="button" className="phone-send" aria-label="Send" disabled={locked || changingModel || desktopOnly} onClick={() => sendText()}><ArrowUpIcon /></button>}
        </div>
      </div>
    </section>}

    {tab === 'status' && <StatusView status={remoteStatus} offline={offline} onModels={openModels}
      onForceStop={() => { if (confirm('Stop all inference?')) void post('/api/force-stop').catch((e) => setError(String(e))) }} />}
    {tab === 'models' && <ModelsView data={models} locked={locked} onBack={() => setTab(modelsFrom)} onChange={changeModel} />}
    {tab === 'settings' && <SettingsView keepScreen={keepScreen} soundOn={soundOn}
      onKeepScreen={() => void toggleWake()} onSound={() => void toggleSound()}
      onNotifications={() => void requestAlerts().then((permission) => setNotice(`Notifications: ${permission}`)).catch((e) => setError(String(e)))} />}
    {tab === 'pitchers' && <PitchersView pitchers={pitchers} locked={locked} onError={setError} />}

    <TabBar tab={tab} fresh={isBlank(active)} locked={locked} waiting={waiting} onTab={setTab} onNew={newChat} />
    {showNapkin && <div className="phone-napkin">
      <div className="phone-view-head"><h2>{showNapkin.title}</h2><button type="button" className="phone-icon-btn" aria-label="Close" onClick={() => setShowNapkin(null)}><XMarkIcon /></button></div>
      <NapkinContent napkin={showNapkin} theme={theme} />
    </div>}
  </main>
}

function priority(status: string): number { return status === 'needs-input' ? 0 : status === 'running' ? 1 : status === 'unseen' ? 2 : 3 }

async function downscale(file: File): Promise<string> {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const ratio = Math.min(1, 1600 / Math.max(image.width, image.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.width * ratio))
    canvas.height = Math.max(1, Math.round(image.height * ratio))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not resize the photo.')
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const png = file.type === 'image/png' ? canvas.toDataURL('image/png') : ''
    return png && png.length < 4 * 1024 * 1024 ? png : canvas.toDataURL('image/jpeg', .82)
  } finally { URL.revokeObjectURL(url) }
}
