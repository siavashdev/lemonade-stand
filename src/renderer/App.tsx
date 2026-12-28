import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { JSX, UIEvent } from 'react'
import type {
  AgentMode,
  AgentTool,
  ApprovalDecision,
  CatalogEntry,
  ChatMessage,
  ContextBreakdown,
  ContextInfo,
  DownloadJob,
  InfluenceMode,
  McpServerState,
  MessageAttachment,
  MessageContentPart,
  ModelInfo,
  Napkin,
  NapkinChoice,
  NapkinKind,
  OptionValues,
  PermissionMode,
  Pitcher,
  PitcherEvent,
  PitcherTrigger,
  PlanStep,
  Recipe,
  RunMode,
  SavedPlan,
  SessionSummary,
  ServerActivity,
  TranscriptEntry
} from '@shared/types'
import { DAY_NAMES, describeTrigger as describeTriggerLabel } from '@shared/schedule'
import { CONTINUABLE_REASONS, CONTINUE_MESSAGE, RUN_PLAN_MESSAGE } from '@shared/end-reasons'
import { LocalHelp } from './LocalHelp'
import {
  buildRecipeAppendix,
  estimateRecipeTokens,
  findSlashToken,
  LARGE_RECIPE_CHARS,
  matchRecipes,
  MAX_RECIPE_CHARS,
  parseRecipeMarkdown,
  removeSlashToken
} from '@shared/recipes'
import {
  ArchiveBoxIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowDownTrayIcon,
  PopOutIcon,
  BookOpenIcon,
  BoltIcon,
  CompassIcon,
  ClockIcon,
  CpuChipIcon,
  CheckIcon,
  ChecklistIcon,
  ChevronRightIcon,
  InformationCircleIcon,
  PlusIcon,
  StarIcon,
  XMarkIcon,
  DocumentTextIcon,
  DocumentPlusIcon,
  ChartBarIcon,
  ChevronUpIcon,
  ExclamationTriangleIcon,
  FolderOpenIcon,
  LightBulbIcon,
  MicrophoneIcon,
  MoonIcon,
  PaperClipIcon,
  PauseIcon,
  PitcherIcon,
  MonogramIcon,
  PlayIcon,
  ServerIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
  SpeakerWaveIcon,
  SpeakerXMarkIcon,
  StopIcon,
  StopSpeakingIcon,
  SunIcon,
  TrashIcon
} from './icons'
import { LogViewer } from './LogViewer'
import { MonitorPanel } from './MonitorPanel'
import { MonitorPill } from './MonitorPill'
import { followsOutput } from './follow-output'
import { groupModels, isDownloadInFlight, splitDownloading } from './model-list'
import {
  initSessions,
  otherSessions,
  reduceSessions,
  sessionStatus,
  toStoredSession,
  type QueuedInfluence,
  type SessionRuntime,
  type SessionStatus
} from './sessions'
import { marked } from 'marked'
import DOMPurify from 'dompurify'

// A "trace" line rendered in the transcript. Chat turns and tool activity share
// the same visual stream so you can watch the agent think. Aliased to the shared
// TranscriptEntry so a conversation can be saved and restored verbatim.
type Entry = TranscriptEntry

// The footer's Permissions menu, from the mode that asks most to the one that
// never does. `tone` is the CSS class that colours it.
const PERMISSION_MODES: {
  mode: PermissionMode
  name: string
  /** Used on the footer button in smaller windows. */
  shortName: string
  description: string
  tone: '' | 'caution' | 'danger'
  Icon: typeof ShieldCheckIcon
}[] = [
  {
    mode: 'manual',
    name: 'Manual permissions',
    shortName: 'Manual',
    description: 'Asks when approval settings don’t apply',
    tone: '',
    Icon: ShieldCheckIcon
  },
  {
    mode: 'ask-per-tool',
    name: 'Ask once per tool',
    shortName: 'Ask once',
    description: 'Asks the first time a chat uses each Pantry tool',
    tone: 'caution',
    Icon: ShieldExclamationIcon
  },
  {
    mode: 'allow-all',
    name: 'Allow all',
    shortName: 'Allow all',
    description: 'Skips tool approvals and keep-going prompts',
    tone: 'danger',
    Icon: ExclamationTriangleIcon
  }
]

// How far the agent goes on its own in the chat on screen.
const AGENT_MODES: { mode: AgentMode; name: string; description: string; Icon: typeof CompassIcon }[] = [
  {
    mode: 'check-in',
    name: 'Check in',
    description: 'Does the task. If you send a message mid-task, answers and waits',
    Icon: CompassIcon
  },
  {
    mode: 'plan',
    name: 'Plan first',
    description: 'Changes nothing until you approve a plan',
    Icon: ChecklistIcon
  },
  {
    mode: 'hands-free',
    name: 'Hands-free',
    description: 'Answers your messages and carries on by itself',
    Icon: BoltIcon
  }
]

// How long the influence lemon must be held to reveal its extra options.
const QUEUE_HOLD_MS = 400

// Reachability of the Lemonade server. 'checking' is the initial/in-flight
// state before the first probe resolves.
type ServerStatus = 'checking' | 'online' | 'offline'

// The two visual themes offered in the top-bar toggle. Persisted in
// localStorage and applied via the data-theme attribute on <html>.
type Theme = 'light' | 'dark'

// The overlays that can be shown one-at-a-time: top-bar/footer popovers
// (connection, context, usage) and the full modals (pantry, models, history,
// and the two log viewers opened from the hamburger menu). A single
// active-panel value enforces that opening one closes any other.
type Panel =
  | 'connection'
  | 'context'
  | 'replycap'
  | 'usage'
  | 'pantry'
  | 'models'
  | 'history'
  | 'pitchers'
  | 'recipes'
  | 'menu'
  | 'loaded'
  | 'permissions'
  | 'mode'
  | 'serverlogs'
  | 'applogs'
  | 'monitor'
  | 'help'

const EXAMPLE_TASKS = [
  { Icon: LightBulbIcon, label: 'Explain a topic', prompt: 'Explain a topic in plain language' },
  { Icon: DocumentTextIcon, label: 'Draft a checklist', prompt: 'Help me draft a checklist' },
  { Icon: FolderOpenIcon, label: 'List my files', prompt: 'List files in my configured folder' }
]

// Convert base64 audio from lemond's TTS into a playable object URL. Rejects
// (rather than swallowing) so callers can surface a playback failure instead of
// leaving the user wondering why it's silent. The optional `register` callback
// receives the live <audio> element before playback starts so callers can keep
// a handle on it (e.g. to stop spoken replies mid-playback).
function playAudio(
  base64: string,
  format: string,
  register?: (audio: HTMLAudioElement) => void
): Promise<void> {
  const mime = format === 'wav' ? 'audio/wav' : format === 'mp3' ? 'audio/mpeg' : `audio/${format}`
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
  const audio = new Audio(url)
  audio.onended = () => URL.revokeObjectURL(url)
  register?.(audio)
  return audio.play().catch((err) => {
    URL.revokeObjectURL(url)
    throw err
  })
}

// Base64-encode raw bytes in chunks. Encoding the whole buffer in one
// String.fromCharCode(...bytes) call can overflow the argument stack for longer
// recordings, so walk it in fixed-size windows instead.
function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

// Lemonade's /audio/transcriptions endpoint only accepts WAV, but the browser's
// MediaRecorder emits WebM/Opus. Decode the recording and re-encode it as a
// 16 kHz mono 16-bit PCM WAV , the format Whisper wants , so the server can read
// it. Returns the WAV bytes.
async function blobToWavBytes(blob: Blob): Promise<Uint8Array> {
  const AudioCtx: typeof AudioContext =
    window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const ctx = new AudioCtx()
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer())
    const mono = downmixToMono(decoded)
    const resampled = resampleTo(mono, decoded.sampleRate, 16000)
    return encodeWav(resampled, 16000)
  } finally {
    void ctx.close()
  }
}

// Average all channels into a single mono track.
function downmixToMono(buffer: AudioBuffer): Float32Array {
  const { numberOfChannels, length } = buffer
  const out = new Float32Array(length)
  for (let ch = 0; ch < numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch)
    for (let i = 0; i < length; i++) out[i] += data[i]
  }
  if (numberOfChannels > 1) {
    for (let i = 0; i < length; i++) out[i] /= numberOfChannels
  }
  return out
}

// Linear-resample a mono signal to the target sample rate. Whisper expects
// 16 kHz; linear interpolation is more than good enough for speech.
function resampleTo(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input
  const ratio = fromRate / toRate
  const outLength = Math.round(input.length / ratio)
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = input[idx] ?? 0
    const b = input[idx + 1] ?? a
    out[i] = a + (b - a) * frac
  }
  return out
}

// Encode a mono Float32 signal as a 16-bit PCM WAV container.
function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const bytesPerSample = 2
  const blockAlign = bytesPerSample // mono
  const byteRate = sampleRate * blockAlign
  const dataSize = samples.length * bytesPerSample
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  const writeString = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }

  writeString(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeString(8, 'WAVE')
  writeString(12, 'fmt ')
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true) // bits per sample
  writeString(36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
    offset += bytesPerSample
  }
  return new Uint8Array(buffer)
}

// Build an accurate, per-model description for an Omni collection. Omni is a
// router recipe: it bundles several component models and routes each request to
// the right one. Prefer the collection's own persona (system_prompt) when set,
// then fall back to listing the bundled components, then a generic summary.
function describeOmni(model: ModelInfo): string {
  const persona = model.systemPrompt?.trim()
  if (persona) {
    const short = persona.length > 140 ? persona.slice(0, 137) + '…' : persona
    return `Omni router , ${short}`
  }
  const parts = model.components ?? []
  if (parts.length > 0) {
    return (
      `Omni router bundling ${parts.length} models: ${parts.join(', ')}. ` +
      'Routes chat, vision, image, speech and transcription to the right one.'
    )
  }
  return (
    'Omni router , loads several models together (chat + image + speech + ' +
    'transcription) and routes each request to the right one.'
  )
}

// Read a File into a `data:` URL so an image can be previewed and, for vision
// models, embedded inline in the outgoing message. Rejects on read failure so
// callers can skip an unreadable attachment instead of hanging.
function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

// Normalize a filesystem path for prefix comparison: unify separators, strip a
// trailing separator, and lowercase (this app ships on Windows, whose paths are
// case-insensitive). Two normalized paths can then be compared as plain strings.
function normalizeFsPath(p: string): string {
  return p
    .replace(/[\\/]+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
}

// Whether `filePath` lives inside one of the agent's accessible filesystem roots.
// Used to decide whether to tell the model a dropped file is openable (inside a
// root) or unreachable (outside every root), so it doesn't confidently reach for
// a filesystem tool that the sandboxed server will just deny.
function isPathReachable(filePath: string, roots: string[]): boolean {
  if (roots.length === 0) return false
  const f = normalizeFsPath(filePath)
  return roots.some((root) => {
    const r = normalizeFsPath(root)
    return f === r || f.startsWith(r + '\\')
  })
}

// Build the model-facing content for a user turn. When images are attached the
// content becomes a multimodal array (text + image parts) so a vision model can
// see them; otherwise it stays a plain string. Paths are split by whether the
// agent's filesystem tools can actually reach them: in-root files are listed as
// available on disk, while out-of-root files are called out explicitly so the
// model explains the boundary instead of trying (and failing) to open them.
function buildUserContent(
  text: string,
  attachments: MessageAttachment[],
  fsRoots: string[]
): string | MessageContentPart[] {
  const withPath = attachments.filter(
    (a): a is MessageAttachment & { path: string } => !!a.path
  )
  const reachable = withPath.filter((a) => isPathReachable(a.path, fsRoots))
  // Images still travel inline (below), so a picture the agent can't open on
  // disk isn't truly inaccessible , only non-image files are worth flagging.
  const unreachable = withPath.filter(
    (a) => !isPathReachable(a.path, fsRoots) && !(a.kind === 'image' && a.dataUrl)
  )

  const blocks: string[] = []
  if (reachable.length > 0) {
    const list = reachable.map((a) => `- ${a.path}`).join('\n')
    blocks.push(`Attached files (available on disk):\n${list}`)
  }
  if (unreachable.length > 0) {
    const list = unreachable.map((a) => `- ${a.name} (${a.path})`).join('\n')
    blocks.push(
      'These attached files are OUTSIDE the folders your filesystem tools can access, so you ' +
        'cannot open them. Do not attempt to read them. Tell the user to move the file into an ' +
        `allowed folder, or to grant access to its location from the Pantry:\n${list}`
    )
  }
  let composed = text
  if (blocks.length > 0) composed = (text ? `${text}\n\n` : '') + blocks.join('\n\n')

  const images = attachments.filter((a) => a.kind === 'image' && a.dataUrl)
  if (images.length === 0) {
    return composed || '(see attached files)'
  }
  const parts: MessageContentPart[] = []
  if (composed) parts.push({ type: 'text', text: composed })
  for (const img of images) {
    parts.push({ type: 'image_url', image_url: { url: img.dataUrl as string } })
  }
  return parts
}

export function App(): JSX.Element {
  // Every chat session the user has open. Each keeps its own transcript, history,
  // plan, prompts and composer draft, and a turn keeps running in the background
  // while another session is on screen (see ./sessions). `sessionId` is the one on
  // screen, and entries, history, busy, plan, ... below are read from its runtime.
  const [store, dispatch] = useReducer(reduceSessions, undefined, () =>
    initSessions(crypto.randomUUID())
  )
  const sessionId = store.activeId
  const active = store.byId[sessionId]
  const {
    entries,
    history,
    busy,
    plan,
    mode,
    permissionMode,
    planApproval,
    napkin,
    napkinChoice,
    pitcherProposal,
    approvals,
    stepLimit,
    breakdown
  } = active
  // Messages sent while a turn is running, waiting for the agent to pick them up.
  const queuedInfluences = active.queued
  const currentTitle = active.title
  // What is typed into the composer. Files/images the user attached to the next
  // message (via paste or drag-drop) are previewed and shown to vision models; any
  // item dragged from disk also carries its absolute path so the agent's
  // filesystem tools can open it.
  const input = active.draft.input
  const recalling = active.draft.recalledEntryIndex !== undefined
  const attachments = active.draft.attachments
  const attachedRecipeIds = active.draft.recipeIds
  // Change one session. Anything that runs after an `await` must pass the id of
  // the session it started in: by then `sessionId` may be another session.
  const patchSession = (id: string, update: (s: SessionRuntime) => SessionRuntime): void =>
    dispatch({ type: 'update', sessionId: id, update })
  const addEntry = (entry: Entry, id: string = sessionId): void =>
    patchSession(id, (s) => ({ ...s, entries: [...s.entries, entry] }))
  const setInput = (value: string | ((prev: string) => string), id: string = sessionId): void =>
    patchSession(id, (s) => ({
      ...s,
      draft: {
        ...s.draft,
        input: typeof value === 'function' ? value(s.draft.input) : value,
        recalledEntryIndex: undefined
      }
    }))
  const setAttachments = (
    update: (prev: MessageAttachment[]) => MessageAttachment[],
    id: string = sessionId
  ): void =>
    patchSession(id, (s) => ({
      ...s,
      draft: { ...s.draft, attachments: update(s.draft.attachments) }
    }))
  const setAttachedRecipeIds = (update: (prev: string[]) => string[]): void =>
    patchSession(sessionId, (s) => ({
      ...s,
      draft: { ...s.draft, recipeIds: update(s.draft.recipeIds) }
    }))
  const setNapkin = (next: Napkin | null): void =>
    patchSession(sessionId, (s) => ({ ...s, napkin: next }))
  const [tools, setTools] = useState<AgentTool[]>([])
  // The folders the agent's filesystem tools can actually read/write, derived
  // from enabled Filesystem MCP servers. Lets the composer tell the model (and
  // the user) when a dropped file lives outside that boundary instead of letting
  // it try a filesystem tool that would be denied.
  const [fsRoots, setFsRoots] = useState<string[]>([])
  // True while a drag hovers the composer, to show the drop affordance.
  const [dragOver, setDragOver] = useState(false)
  const [speak, setSpeak] = useState(false)
  // Whether the model may think before answering (toggled from the footer status bar).
  const [thinking, setThinking] = useState(true)
  // True while a synthesized reply is actively playing, so the UI can offer a
  // stop control (spoken replies are otherwise unstoppable once started).
  const [speaking, setSpeaking] = useState(false)
  const permission = PERMISSION_MODES.find((m) => m.mode === permissionMode)!
  const agentMode = AGENT_MODES.find((m) => m.mode === mode)!
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  // Whether the sticky plan bar is expanded to show the full checklist.
  const [planExpanded, setPlanExpanded] = useState(false)
  // User-initiated napkin creation form; shown from the top-bar button.
  const [showNapkinCreator, setShowNapkinCreator] = useState(false)
  const [serverStatus, setServerStatus] = useState<ServerStatus>('checking')
  const [connectionBusy, setConnectionBusy] = useState(false)
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const [context, setContext] = useState<ContextInfo | null>(null)
  const [contextBusy, setContextBusy] = useState(false)
  const [contextError, setContextError] = useState<string | null>(null)
  const [compacting, setCompacting] = useState(false)
  // Exactly one overlay (popover or modal) can be open at a time. Opening any
  // panel replaces whatever was showing, so clicking a second control always
  // dismisses the first , no stacking of windows on top of each other.
  const [activePanel, setActivePanel] = useState<Panel | null>(null)
  const [textSize, setTextSize] = useState(() => {
    const saved = Number(localStorage.getItem('chatTextSize'))
    return saved === 18 || saved === 20 ? saved : 16
  })
  const [reducedMotion, setReducedMotion] = useState(() => localStorage.getItem('reduceMotion') === 'true')
  const [updateChecks, setUpdateChecks] = useState(() => localStorage.getItem('releaseChecks') === 'true')
  const [releaseStatus, setReleaseStatus] = useState<{ update?: string; error?: string }>({})
  useEffect(() => {
    document.documentElement.toggleAttribute('data-reduce-motion', reducedMotion)
    localStorage.setItem('reduceMotion', String(reducedMotion))
  }, [reducedMotion])
  useEffect(() => {
    localStorage.setItem('chatTextSize', String(textSize))
  }, [textSize])
  useEffect(() => {
    localStorage.setItem('releaseChecks', String(updateChecks))
    setReleaseStatus({})
    if (!updateChecks) return
    let active = true
    window.api.checkForRelease()
      .then((update) => { if (active && update) setReleaseStatus({ update }) })
      .catch((error) => { if (active) setReleaseStatus({ error: String(error) }) })
    return () => { active = false }
  }, [updateChecks])
  const togglePanel = (p: Panel): void => setActivePanel((cur) => (cur === p ? null : p))
  const closePanel = (): void => setActivePanel(null)
  // Open Monitoring: bring the detached window forward if the user already
  // popped it out, otherwise show the in-app overlay.
  const openMonitoring = (): void => {
    window.api
      .focusMonitorWindow()
      .then((focused) => (focused ? closePanel() : setActivePanel('monitor')))
      .catch(() => setActivePanel('monitor'))
  }
  // Anchored popovers have no backdrop of their own, unlike the
  // full-screen panels (Pantry, History, Models, …) which already close on a
  // backdrop click. Each wrapper below is ref'd so a pointerdown anywhere
  // outside the open popover's own wrapper closes it, matching how the other
  // panels behave instead of requiring the explicit × button.
  const menuPanelRef = useRef<HTMLDivElement>(null)
  const contextPanelRef = useRef<HTMLDivElement>(null)
  const replyCapPanelRef = useRef<HTMLDivElement>(null)
  const usagePanelRef = useRef<HTMLDivElement>(null)
  const connectionPanelRef = useRef<HTMLDivElement>(null)
  const modelsControlPanelRef = useRef<HTMLDivElement>(null)
  const permissionsPanelRef = useRef<HTMLDivElement>(null)
  const modePanelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const refByPanel: Partial<Record<Panel, React.RefObject<HTMLDivElement | null>>> = {
      menu: menuPanelRef,
      context: contextPanelRef,
      replycap: replyCapPanelRef,
      usage: usagePanelRef,
      connection: connectionPanelRef,
      loaded: modelsControlPanelRef,
      permissions: permissionsPanelRef,
      mode: modePanelRef
    }
    const ref = activePanel ? refByPanel[activePanel] : undefined
    if (!ref) return
    function handlePointerDown(e: PointerEvent): void {
      if (ref?.current && !ref.current.contains(e.target as Node)) closePanel()
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePanel])
  // Model download/loading state lifted to the app shell so the Models button in
  // the status bar can double as a progress indicator even when the Models panel
  // is closed. `downloads` mirrors the server's active jobs; `modelBusyId` is set
  // while a model is being loaded into memory.
  const [downloads, setDownloads] = useState<Record<string, DownloadJob>>({})
  const [modelBusyId, setModelBusyId] = useState<string | null>(null)
  // Snapshot of the server's known models, kept at the shell so the footer can
  // show which ones are currently loaded in memory (the server can hold several
  // at once) without opening the full Models panel.
  const [models, setModels] = useState<ModelInfo[]>([])
  const [thinkingPhrases, setThinkingPhrases] = useState<string[]>([])
  const [thinkingPhrase, setThinkingPhrase] = useState('')
  const [thinkingTick, setThinkingTick] = useState(0)
  const [theme, setTheme] = useState<Theme>(
    () => (localStorage.getItem('theme') as Theme | null) ?? 'dark'
  )
  const [version, setVersion] = useState('')
  // Saved conversations on disk, backing the History panel. The ones open in this
  // window (the store above) are the live truth for those sessions.
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [pitchers, setPitchers] = useState<Pitcher[]>([])
  // Saved recipes (SKILL.md-style procedures). The enabled ones are offered in
  // the composer's picker so the user can attach one to the next message.
  const [recipes, setRecipes] = useState<Recipe[]>([])
  const [showRecipePicker, setShowRecipePicker] = useState(false)
  // Typing "/" in the composer opens the same recipe list as the book button.
  const [caret, setCaret] = useState(0)
  const [slashIndex, setSlashIndex] = useState(0)
  const [slashDismissedAt, setSlashDismissedAt] = useState<number | null>(null)
  // Holding the influence lemon opens a small menu with the "after done" option.
  const [showQueueMenu, setShowQueueMenu] = useState(false)
  const queueMenuRef = useRef<HTMLSpanElement>(null)
  const queueHoldTimer = useRef<number | null>(null)
  const queueHoldFired = useRef(false)

  function startQueueHold(): void {
    queueHoldFired.current = false
    cancelQueueHold()
    queueHoldTimer.current = window.setTimeout(() => {
      queueHoldTimer.current = null
      queueHoldFired.current = true
      setShowQueueMenu(true)
    }, QUEUE_HOLD_MS)
  }

  function cancelQueueHold(): void {
    if (queueHoldTimer.current !== null) window.clearTimeout(queueHoldTimer.current)
    queueHoldTimer.current = null
  }

  // Close the menu on an outside click or Escape, and when its button goes away.
  const canInfluence = busy && (input.trim() !== '' || attachments.length > 0)
  useEffect(() => {
    if (!canInfluence) {
      setShowQueueMenu(false)
      return
    }
    if (!showQueueMenu) return
    const onDown = (e: MouseEvent): void => {
      if (!queueMenuRef.current?.contains(e.target as Node)) setShowQueueMenu(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setShowQueueMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [canInfluence, showQueueMenu])
  // Ids of Pitchers currently pouring in the background, driven by
  // pitcher_started / pitcher_finished events. Backs the sticky "pouring…" bar
  // shown above the composer, each row with its own Stop button.
  const [runningPitchers, setRunningPitchers] = useState<string[]>([])
  // The revision last sent to disk, so an unsuccessful autosave doesn't loop.
  // A session loaded from disk already counts as saved.
  const savedRevisionRef = useRef<Record<string, number>>({})
  // The history length each session's title was last requested for, so a failed
  // suggestion is retried only once the conversation has moved on.
  const titleRequestedRef = useRef<Record<string, number>>({})
  // Bumped by every History open, so a slow load can't override a later choice.
  const openRequestRef = useRef(0)
  // The session on screen, for listeners registered once that must not act on a
  // stale one (spoken replies play only for it).
  const activeIdRef = useRef(sessionId)
  useEffect(() => {
    activeIdRef.current = sessionId
  }, [sessionId])
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const historySearchRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  // Whether the transcript follows new output; off while the user reads further up.
  // The ref is what scrolling acts on; the state only shows the jump button.
  const followRef = useRef(true)
  const [following, setFollowing] = useState(true)
  const lastScrollTopRef = useRef(0)
  const shownSessionRef = useRef(sessionId)
  // Active microphone recorder and the audio chunks it has produced so far.
  // Held in refs (not state) so the MediaRecorder callbacks always see the
  // latest values without re-rendering on every chunk.
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  // The <audio> element for the spoken reply currently playing, if any. Held in
  // a ref so it can be paused/stopped without threading it through render state.
  const currentAudioRef = useRef<HTMLAudioElement | null>(null)
  // Set when the user halts a transcription via the stop button, so the aborted
  // request rejects quietly instead of surfacing as a transcription error.
  const transcribeCancelledRef = useRef(false)

  // Apply and persist the chosen theme by flipping the data-theme attribute the
  // CSS variables key off of.
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem('theme', theme)
  }, [theme])

  // Swallow drag-and-drop events outside the composer so a file dropped on the
  // window edge can't make Electron navigate away from the app to open it.
  useEffect(() => {
    const prevent = (e: DragEvent): void => e.preventDefault()
    window.addEventListener('dragover', prevent)
    window.addEventListener('drop', prevent)
    return () => {
      window.removeEventListener('dragover', prevent)
      window.removeEventListener('drop', prevent)
    }
  }, [])

  // Refresh the connected-tool catalogue shown in the top bar. Called on mount
  // and whenever the Pantry changes what's stocked.
  function refreshTools(): void {
    window.api.listTools().then(setTools).catch(() => setTools([]))
  }

  // Re-derive which folders the agent's filesystem tools can reach, from the
  // enabled Filesystem MCP server(s). Refreshed alongside tools so the composer
  // always knows the current file-access boundary.
  function refreshFsRoots(): void {
    window.api
      .listServers()
      .then((servers) =>
        setFsRoots(
          servers
            .filter((s) => s.enabled && s.id === 'filesystem' && !!s.path)
            .map((s) => s.path as string)
        )
      )
      .catch(() => setFsRoots([]))
  }

  // Re-read the active model's context budget for the top-bar badge.
  function refreshContext(): void {
    window.api
      .getContextInfo()
      .then(setContext)
      .catch(() => setContext(null))
  }

  // Re-pull the server's model list so the footer's loaded-models indicator
  // reflects what's currently resident in memory. Best-effort: on failure (e.g.
  // server offline) the list simply empties and the indicator hides.
  function refreshModels(): void {
    window.api
      .listModels()
      .then(setModels)
      .catch(() => setModels([]))
  }

  // Poll the server's model-download jobs so the status-bar Models button can
  // show live download progress no matter where it was started (or whether the
  // Models panel is open). Finished jobs are cleared from the server so the
  // indicator settles once a download completes.
  useEffect(() => {
    let alive = true
    const poll = async (): Promise<void> => {
      const jobs = await window.api.listDownloads().catch(() => [] as DownloadJob[])
      if (!alive) return
      const byId: Record<string, DownloadJob> = {}
      for (const j of jobs) byId[j.modelName] = j
      setDownloads(byId)
      for (const j of jobs) {
        if (j.complete && j.status === 'completed') {
          void window.api.controlDownload(j.id, 'remove').catch(() => {})
        }
      }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 2000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])

  // Start a server-owned download and optimistically show it right away (the
  // poll above then keeps it live). Throws so the Models panel can surface a
  // start failure inline.
  const downloadModel = async (id: string): Promise<void> => {
    const job = await window.api.downloadModel(id)
    setDownloads((prev) => ({ ...prev, [job.modelName]: job }))
  }

  // Cancel + remove a download job, dropping it from the indicator immediately.
  const cancelModelDownload = async (job: DownloadJob): Promise<void> => {
    await window.api.controlDownload(job.id, 'cancel').catch(() => {})
    await window.api.controlDownload(job.id, 'remove').catch(() => {})
    setDownloads((prev) => {
      const next = { ...prev }
      delete next[job.modelName]
      return next
    })
  }

  // Aggregate progress across all in-flight downloads, for the status-bar
  // Models button. `null` when nothing is downloading.
  const activeDownloads = Object.values(downloads).filter(
    (j) => j.running || j.status === 'downloading'
  )
  const downloadPercent = activeDownloads.length
    ? Math.round(
        activeDownloads.reduce((sum, j) => sum + (j.percent || 0), 0) / activeDownloads.length
      )
    : null
  const modelLoading = modelBusyId != null
  // Models the server currently holds in memory. The server can keep several
  // resident at once; the footer surfaces this so the user can see and switch
  // between them without opening the full Models panel.
  const loadedModels = models.filter((m) => m.loaded)

  // Recompute a session's per-category context usage for the live indicator.
  // Cheap and local (a size estimate in main), so it's safe to call after every
  // turn. The result goes to the session it was computed for, not whichever one
  // is on screen when it arrives.
  function refreshBreakdown(id: string, msgs: ChatMessage[]): void {
    window.api
      .getContextBreakdown(msgs)
      .then((b) => patchSession(id, (s) => ({ ...s, breakdown: b })))
      .catch(() => patchSession(id, (s) => ({ ...s, breakdown: null })))
  }

  // The "Compact Conversation" button: summarize older messages on demand,
  // adopt the compacted history, and note it in the transcript.
  async function compactNow(): Promise<void> {
    if (compacting || busy) return
    const id = sessionId
    setCompacting(true)
    try {
      const compacted = await window.api.compactHistory(history)
      if (compacted) {
        patchSession(id, (s) => ({
          ...s,
          history: compacted,
          entries: [
            ...s.entries,
            { kind: 'warning', text: 'Compacted older messages to free up context.' }
          ]
        }))
        refreshBreakdown(id, compacted)
      } else {
        addEntry(
          { kind: 'warning', text: 'Nothing to compact yet , the conversation is still short.' },
          id
        )
      }
      closePanel()
    } catch (err) {
      addEntry({ kind: 'error', text: `Couldn't compact: ${String(err)}` }, id)
    } finally {
      setCompacting(false)
    }
  }

  // Reload the saved-conversation list backing the history sidebar.
  function refreshSessions(): void {
    window.api.listSessions().then(setSessions).catch((err) => {
      setHistoryError(`Could not list saved conversations: ${String(err)}`)
    })
  }

  // Reload the configured Pitchers (scheduled tasks) backing the Pitchers panel.
  function refreshPitchers(): void {
    window.api.listPitchers().then(setPitchers).catch(() => setPitchers([]))
  }

  // Reload the saved recipes, dropping any attached id that no longer exists
  // from every session's composer.
  function updateRecipes(list: Recipe[]): void {
    setRecipes(list)
    dispatch({
      type: 'update_all',
      update: (s) => ({
        ...s,
        draft: {
          ...s.draft,
          recipeIds: s.draft.recipeIds.filter((id) => list.some((r) => r.id === id && r.enabled))
        }
      })
    })
  }
  function refreshRecipes(): void {
    window.api.listRecipes().then(updateRecipes).catch(() => updateRecipes([]))
  }

  // Write a session (model history + visual transcript) to disk. Every session is
  // saved under its own id, whichever one is on screen, once its turn settles.
  function persist(s: SessionRuntime): void {
    savedRevisionRef.current[s.id] = s.revision
    window.api
      .saveSession(toStoredSession(s, context?.model))
      .then((list) => {
        setSessions(list)
        if (savedRevisionRef.current[s.id] === s.revision) {
          patchSession(s.id, (current) =>
            current.saveError ? { ...current, saveError: undefined } : current
          )
        }
      })
      .catch((err) => {
        console.error('[history] could not save conversation:', err)
        if (savedRevisionRef.current[s.id] === s.revision) {
          patchSession(s.id, (current) => ({ ...current, saveError: String(err) }))
        }
      })
  }

  // Start another conversation. The one on screen is left exactly as it is, still
  // running if a turn is in flight: sessions never stop or clear each other.
  function newSession(): void {
    openRequestRef.current++
    // Reuse a blank session (including its draft), but start in Manual.
    if (entries.length === 0 && history.length === 0 && !busy) {
      if (permissionMode !== 'manual') {
        patchSession(sessionId, (s) => ({ ...s, permissionMode: 'manual' }))
      }
      requestAnimationFrame(() => inputRef.current?.focus())
      return
    }
    dispatch({ type: 'create', sessionId: crypto.randomUUID() })
    setPlanExpanded(false)
    // Move focus to the composer so the user can immediately start typing
    // instead of leaving focus on the button (which would swallow keystrokes).
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  // Put a saved conversation on screen so the user can continue it. A session
  // that is already open here (running, or just finished) is shown as it is right
  // now; the copy on disk only holds what was last saved. Whatever was on screen
  // stays where it is, running if a turn is in flight.
  function openSession(id: string): void {
    const request = ++openRequestRef.current
    setHistoryError(null)
    if (id === sessionId) {
      closePanel()
      return
    }
    setPlanExpanded(false)
    if (store.byId[id]) {
      dispatch({ type: 'activate', sessionId: id })
      closePanel()
      return
    }
    window.api
      .loadSession(id)
      .then((session) => {
        // Ignore a slow load once the user has chosen something else.
        if (request !== openRequestRef.current) return
        if (!session) {
          setHistoryError('Could not open the saved conversation. It may be damaged or missing.')
          refreshSessions()
          return
        }
        savedRevisionRef.current[session.id] = 0
        dispatch({ type: 'open', session })
        closePanel()
      })
      .catch((err) => {
        if (request === openRequestRef.current) {
          setHistoryError(`Could not open the conversation: ${String(err)}`)
        }
      })
  }

  // Delete a saved conversation. A session open here goes with it, and its turn is
  // stopped first so it can't keep working for a conversation that no longer
  // exists. If it's the one on screen, a fresh one takes its place.
  function removeSession(id: string): void {
    setHistoryError(null)
    if (store.byId[id]?.busy) window.api.cancelMessage(id)
    delete savedRevisionRef.current[id]
    delete titleRequestedRef.current[id]
    dispatch({ type: 'remove', sessionId: id, fallbackId: crypto.randomUUID() })
    window.api.deleteSession(id).then(setSessions).catch((err) => {
      setHistoryError(`Could not delete the conversation: ${String(err)}`)
      refreshSessions()
    })
  }

  // Wipe all saved conversations and reset to a fresh, empty session. Every
  // running turn is stopped, since the sessions they belong to are going away.
  function clearHistory(): void {
    setHistoryError(null)
    for (const s of Object.values(store.byId)) {
      if (s.busy) window.api.cancelMessage(s.id)
    }
    savedRevisionRef.current = {}
    titleRequestedRef.current = {}
    openRequestRef.current++
    dispatch({ type: 'reset', sessionId: crypto.randomUUID() })
    setPlanExpanded(false)
    window.api.clearSessions().then(setSessions).catch((err) => {
      setHistoryError(`Could not clear History: ${String(err)}`)
      refreshSessions()
    })
  }

  useEffect(() => {
    refreshTools()
    refreshFsRoots()
    window.api.getSpeak().then(setSpeak).catch(() => setSpeak(false))
    window.api.getThinking().then(setThinking).catch(() => setThinking(true))
    refreshContext()
    refreshModels()
    refreshSessions()
    refreshPitchers()
    refreshRecipes()
    window.api.getAppVersion().then(setVersion).catch(() => setVersion(''))
    window.api
      .getThinkingPhrases()
      .then(setThinkingPhrases)
      .catch(() => setThinkingPhrases([]))
  }, [])

  // Keep the Pitchers list fresh as scheduled/manual pours change their status,
  // and refresh the history list when a pour saves a new conversation. Every
  // pour , success OR failure , now saves a conversation, so refresh on any
  // finish so a failed run's transcript shows up in History too.
  useEffect(() => {
    return window.api.onPitcherEvent((evt: PitcherEvent) => {
      refreshPitchers()
      if (evt.type === 'pitcher_started') {
        setRunningPitchers((ids) => (ids.includes(evt.id) ? ids : [...ids, evt.id]))
      } else if (evt.type === 'pitcher_finished') {
        setRunningPitchers((ids) => ids.filter((x) => x !== evt.id))
        refreshSessions()
      }
    })
  }, [])

  // Route every agent event to the session whose turn produced it. One listener
  // for the app's lifetime: a turn keeps reporting to its own session however
  // many others are running, and whichever one is on screen.
  useEffect(() => {
    return window.api.onAgentEvent((id, event) => dispatch({ type: 'event', sessionId: id, event }))
  }, [])

  // Autosave each session whose turn has settled and whose saved content changed
  // (including ones that finished in the background). Sessions loaded from disk
  // count as saved, so merely viewing an old chat doesn't bump its timestamp.
  useEffect(() => {
    for (const s of Object.values(store.byId)) {
      if (s.busy || s.history.length === 0) continue
      if (savedRevisionRef.current[s.id] === s.revision) continue
      persist(s)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store])

  // Once a session's first full exchange exists, ask the model for a short title.
  // Best effort and non-blocking; failures leave the trimmed-first-message
  // fallback. Done for every session, so one that finished in the background
  // gets its title without being opened.
  useEffect(() => {
    for (const s of Object.values(store.byId)) {
      if (s.title || s.busy || titleRequestedRef.current[s.id] === s.history.length) continue
      if (!s.history.some((m) => m.role === 'user')) continue
      if (!s.history.some((m) => m.role === 'assistant')) continue
      titleRequestedRef.current[s.id] = s.history.length
      const id = s.id
      window.api
        .suggestTitle(s.history)
        .then((title) => {
          if (title) dispatch({ type: 'title', sessionId: id, title })
        })
        .catch(() => {})
    }
  }, [store])

  // Keep the context-usage indicator current: recompute the per-category split
  // whenever the conversation on screen settles or the model's context window
  // changes. (While a turn runs, its own context_usage events drive it.)
  useEffect(() => {
    if (busy) return
    refreshBreakdown(sessionId, history)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history, busy, context?.contextSize, tools.length, sessionId])

  // While the agent is working , or audio is being transcribed , cycle a fresh
  // playful phrase. The first phrase is picked when the work starts; subsequent
  // phrases are advanced by the lemon's squeeze finishing (see onAnimationEnd
  // below), so the text swap stays in sync with the animation.
  useEffect(() => {
    if (!(busy || transcribing) || thinkingPhrases.length === 0) return
    setThinkingPhrase(thinkingPhrases[Math.floor(Math.random() * thinkingPhrases.length)])
    setThinkingTick((t) => t + 1)
  }, [busy, transcribing, thinkingPhrases])

  // Advance to the next phrase once the lemon's squeeze completes, and bump the
  // tick so the lemon remounts and squeezes again for the new phrase.
  function nextThinkingPhrase(): void {
    if (thinkingPhrases.length === 0) return
    setThinkingPhrase(thinkingPhrases[Math.floor(Math.random() * thinkingPhrases.length)])
    setThinkingTick((t) => t + 1)
  }

  // Reload the model with a new runtime context size via the server's /load.
  async function applyContextSize(ctxSize: number): Promise<void> {
    setContextBusy(true)
    setContextError(null)
    try {
      const info = await window.api.setContextSize(ctxSize)
      setContext({
        model: info.model,
        contextSize: info.contextSize,
        maxContextWindow: info.maxContextWindow,
        reserve: info.reserve,
        maxCompletionTokens: info.maxCompletionTokens,
        source: info.source
      })
      if (info.error) setContextError(info.error)
      else closePanel()
    } catch (err) {
      setContextError(String(err))
    } finally {
      setContextBusy(false)
    }
  }

  // Update the reply-length cap (max_completion_tokens) live. Unlike context
  // size this needs no server reload , it just changes the value sent on the
  // next completion , so it applies instantly and persists across restarts.
  async function applyReplyCap(tokens: number): Promise<void> {
    setContextBusy(true)
    setContextError(null)
    try {
      const info = await window.api.setMaxCompletionTokens(tokens)
      setContext(info)
      closePanel()
    } catch (err) {
      setContextError(String(err))
    } finally {
      setContextBusy(false)
    }
  }

  // Point the app at a different Lemonade server. On success, persist happens in
  // main; here we reflect the fresh online/offline result and re-pull anything
  // that depends on the server (models, context budget, connected tools).
  async function applyConnection(baseUrl: string, apiKey: string): Promise<void> {
    setConnectionBusy(true)
    setConnectionError(null)
    try {
      const result = await window.api.setConnection({ baseUrl, apiKey })
      setServerStatus(result.online ? 'online' : 'offline')
      refreshContext()
      refreshModels()
      refreshTools()
      if (result.online) closePanel()
      else setConnectionError('Saved, but the server is still unreachable at that URL.')
    } catch (err) {
      setConnectionError(String(err))
    } finally {
      setConnectionBusy(false)
    }
  }

  // Poll the Lemonade server's health so the indicator reflects it going up or
  // down while the app is open. Runs immediately, then every 5s.
  useEffect(() => {
    let active = true
    const probe = (): void => {
      window.api
        .checkHealth()
        .then((ok) => {
          if (active) setServerStatus(ok ? 'online' : 'offline')
        })
        .catch(() => {
          if (active) setServerStatus('offline')
        })
    }
    probe()
    const timer = setInterval(probe, 5000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])

  // Refresh the model list whenever the server is online, so the footer's
  // loaded-models indicator stays live , the server can load or LRU-evict
  // models on its own (and other clients can too), so we re-poll on a modest
  // cadence rather than only on in-app actions. The interval is torn down while
  // offline to avoid pointless failing fetches.
  useEffect(() => {
    if (serverStatus !== 'online') return
    refreshModels()
    const timer = setInterval(refreshModels, 6000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverStatus])

  // Auto-close the loaded-models popover if the number of resident models drops
  // to one or fewer (e.g. after an unload) , the quick-switch popover only makes
  // sense while several are in memory.
  useEffect(() => {
    if (activePanel === 'loaded' && loadedModels.length <= 1) closePanel()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePanel, loadedModels.length])

  // Switch the app's active chat model to an already-loaded one from the footer
  // popover. Reuses the shell's model-loading busy flag so the status button
  // shows its "loading…" state during the swap.
  async function useLoadedModel(id: string): Promise<void> {
    setModelBusyId(id)
    try {
      setModels(await window.api.loadModel(id))
      refreshContext()
    } catch {
      refreshModels()
    } finally {
      setModelBusyId(null)
    }
  }

  // Free an idle loaded model's memory from the footer popover. Refreshes the
  // list so the freed model drops out of the loaded set.
  async function unloadLoadedModel(id: string): Promise<void> {
    setModelBusyId(id)
    try {
      setModels(await window.api.unloadModel(id))
    } catch {
      refreshModels()
    } finally {
      setModelBusyId(null)
    }
  }

  // A layout effect, so the scroll lands before any scroll event can see the
  // taller content and mistake it for the user having moved away.
  useLayoutEffect(() => {
    if (shownSessionRef.current !== sessionId) {
      shownSessionRef.current = sessionId
      setFollow(true)
    }
    const el = scrollRef.current
    if (!el || !followRef.current) return
    el.scrollTo({ top: el.scrollHeight })
    lastScrollTopRef.current = el.scrollTop
  }, [sessionId, entries, approvals, busy, stepLimit, planApproval])

  // A plan put up for approval is opened so its steps can be read.
  useEffect(() => {
    if (plan?.status === 'draft') setPlanExpanded(true)
  }, [sessionId, plan?.status])

  function onTranscriptScroll(e: UIEvent<HTMLDivElement>): void {
    const el = e.currentTarget
    setFollow(followsOutput(followRef.current, lastScrollTopRef.current, el))
    lastScrollTopRef.current = el.scrollTop
  }

  function setFollow(next: boolean): void {
    followRef.current = next
    setFollowing(next)
  }

  function jumpToLatest(): void {
    setFollow(true)
    const el = scrollRef.current
    if (el) {
      el.scrollTo({ top: el.scrollHeight })
      lastScrollTopRef.current = el.scrollTop
    }
    // The button goes away; keep the keyboard somewhere useful.
    inputRef.current?.focus()
  }

  // The main process reconnects enabled-but-disconnected MCP servers in the
  // background (e.g. the Lemonade Gateway once its server is finally running).
  // When one comes online, pull the freshly available tools and file-access
  // roots in so the agent can use them without waiting for the next user action.
  useEffect(() => {
    return window.api.onServersChanged(() => {
      refreshTools()
      refreshFsRoots()
    })
  }, [])


  // Persistent listener for synthesized speech. TTS is fire-and-forget in the
  // main process, so the 'audio' event often arrives *after* the turn's 'done'.
  // Handling it here , for the app's lifetime , means late audio still plays
  // instead of being dropped. Only the session on screen is spoken: a reply that
  // finished in the background is read, not heard over what you're doing.
  useEffect(() => {
    const off = window.api.onAgentEvent((id, event) => {
      if (event.type !== 'audio') return
      if (window.api.debug) {
        console.log(`[tts] renderer received audio event: ${event.base64.length} b64 chars`)
      }
      if (id !== activeIdRef.current) return
      void playAudio(event.base64, event.format, (audio) => {
        // A newer reply supersedes any still-playing one: stop the old audio so
        // replies don't overlap, then track the new element and mark us speaking.
        currentAudioRef.current?.pause()
        currentAudioRef.current = audio
        setSpeaking(true)
        const clear = (): void => {
          if (currentAudioRef.current === audio) {
            currentAudioRef.current = null
            setSpeaking(false)
          }
        }
        audio.addEventListener('ended', clear)
        audio.addEventListener('pause', clear)
      })
        .then(() => {
          if (window.api.debug) console.log('[tts] renderer playback started')
        })
        .catch((err) => {
          setSpeaking(false)
          console.error('[tts] renderer playback failed:', err)
          dispatch({
            type: 'update',
            sessionId: id,
            update: (s) => ({
              ...s,
              entries: [
                ...s.entries,
                { kind: 'error', text: `Couldn't play spoken reply: ${String(err)}` }
              ]
            })
          })
        })
    })
    return off
  }, [])

  function decide(id: string, decision: ApprovalDecision): void {
    window.api.respondApproval(id, decision)
    patchSession(sessionId, (s) => ({ ...s, approvals: s.approvals.filter((p) => p.id !== id) }))
  }

  // Answer the "keep going past the step limit?" prompt. Continuing grants the
  // agent another budget; stopping ends the turn.
  function decideContinue(cont: boolean): void {
    if (stepLimit) window.api.respondStepLimit(stepLimit.id, cont)
    patchSession(sessionId, (s) => ({ ...s, stepLimit: null }))
  }

  // Answer the model's request to carry out the plan. Approving it also switches
  // this chat to the mode picked, so later messages are handled that way too.
  function decidePlan(mode: RunMode | null): void {
    if (!planApproval) return
    window.api.respondPlanApproval(planApproval.id, mode)
    patchSession(sessionId, (s) => ({ ...s, planApproval: null, ...(mode ? { mode } : {}) }))
  }

  function chooseAgentMode(mode: AgentMode): void {
    patchSession(sessionId, (s) => ({ ...s, mode }))
    closePanel()
  }

  // Run the saved plan from the plan bar, in the mode picked.
  function runPlan(mode: RunMode): void {
    if (plan) void sendText(RUN_PLAN_MESSAGE, { mode, plan: { ...plan, status: 'running' } })
  }

  // Carry on after an early end. A paused plan goes back to running, except in
  // Plan first, where it has to be approved.
  function continueWork(): void {
    const resumes = plan?.status === 'paused' && active.mode !== 'plan'
    void sendText(CONTINUE_MESSAGE, resumes ? { plan: { ...plan, status: 'running' } } : {})
    // The button goes away with the send; keep the keyboard in the composer.
    inputRef.current?.focus()
  }

  // Answer a pending ask_napkin clarification: send the chosen option id back to
  // the (blocked) agent loop and echo the choice into the transcript as if the
  // user had typed it, so the decision is visible and saved.
  function chooseNapkin(choiceId: string): void {
    if (!napkinChoice) return
    window.api.respondNapkinChoice(napkinChoice.id, choiceId)
    const picked = napkinChoice.choices.find((c) => c.id === choiceId)
    patchSession(sessionId, (s) => ({
      ...s,
      napkinChoice: null,
      entries: [...s.entries, { kind: 'user', text: picked ? picked.label : choiceId }]
    }))
  }

  // Answer a pending create_pitcher proposal. Saving persists the reviewed task
  // (with whatever tool whitelist the user granted) and reports success back to
  // the blocked agent loop; cancelling reports a decline. Either way the loop
  // resumes.
  async function saveProposedPitcher(p: Pitcher): Promise<void> {
    if (!pitcherProposal) return
    const owner = sessionId
    const { id } = pitcherProposal
    try {
      setPitchers(await window.api.savePitcher(p))
    } finally {
      window.api.respondPitcherProposal(id, { saved: true, name: p.name })
      patchSession(owner, (s) => ({ ...s, pitcherProposal: null }))
    }
  }
  function cancelProposedPitcher(): void {
    if (!pitcherProposal) return
    window.api.respondPitcherProposal(pitcherProposal.id, {
      saved: false,
      name: pitcherProposal.draft.name
    })
    patchSession(sessionId, (s) => ({ ...s, pitcherProposal: null }))
  }

  async function toggleSpeak(): Promise<void> {
    const id = sessionId
    try {
      const next = await window.api.setSpeak(!speak)
      setSpeak(next)
      // Turning spoken replies off should also silence anything mid-playback.
      if (!next) stopSpeaking()
    } catch (err) {
      addEntry({ kind: 'error', text: `Could not save the spoken-reply setting: ${String(err)}` }, id)
    }
  }

  function choosePermissionMode(mode: PermissionMode): void {
    patchSession(sessionId, (s) => ({ ...s, permissionMode: mode }))
    if (busy) window.api.setPermissionMode(sessionId, mode)
    closePanel()
  }

  // Halt the spoken reply currently playing (if any). Pausing fires the 'pause'
  // listener wired up in the audio handler, which clears the ref and state.
  function stopSpeaking(): void {
    const audio = currentAudioRef.current
    if (!audio) return
    audio.pause()
    audio.currentTime = 0
    currentAudioRef.current = null
    setSpeaking(false)
  }

  // Transcribe the just-finished recording and drop the recognized text into
  // the composer of the session it was recorded in, so the user can review/edit
  // it before sending (even if they have since switched to another session).
  async function transcribeRecording(id: string): Promise<void> {
    const chunks = chunksRef.current
    chunksRef.current = []
    if (chunks.length === 0) return
    const blob = new Blob(chunks, { type: chunks[0].type || 'audio/webm' })
    transcribeCancelledRef.current = false
    setTranscribing(true)
    try {
      // The server only accepts WAV, so transcode the WebM/Opus recording to a
      // 16 kHz mono WAV before sending.
      const wav = await blobToWavBytes(blob)
      const text = (await window.api.transcribe(bytesToBase64(wav), 'audio/wav')).trim()
      if (text) setInput((prev) => (prev ? `${prev} ${text}` : text), id)
    } catch (err) {
      // A user-triggered halt rejects the transcribe call; swallow it rather
      // than reporting a failure the user deliberately caused.
      if (!transcribeCancelledRef.current) {
        addEntry({ kind: 'error', text: `Couldn't transcribe audio: ${String(err)}` }, id)
      }
    } finally {
      setTranscribing(false)
    }
  }

  // Start capturing from the microphone. Prompts for mic access on first use;
  // the recorded audio is transcribed once recording stops.
  async function startRecording(): Promise<void> {
    if (recording || busy || transcribing) return
    const id = sessionId
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const recorder = new MediaRecorder(stream)
      chunksRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data)
      }
      recorder.onstop = () => {
        // Release the mic so the OS indicator clears, then transcribe.
        stream.getTracks().forEach((track) => track.stop())
        recorderRef.current = null
        void transcribeRecording(id)
      }
      recorderRef.current = recorder
      recorder.start()
      setRecording(true)
    } catch (err) {
      addEntry({ kind: 'error', text: `Couldn't access the microphone: ${String(err)}` }, id)
    }
  }

  // Stop the active recording; onstop kicks off transcription.
  function stopRecording(): void {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    setRecording(false)
  }

  function toggleRecording(): void {
    if (recording) stopRecording()
    else void startRecording()
  }

  // Halt whatever the send lemon is currently busy with , the turn of the session
  // on screen or an audio transcription , so the user can immediately start over.
  // Other sessions keep running.
  function stop(): void {
    if (busy) window.api.cancelMessage(sessionId)
    if (transcribing) {
      transcribeCancelledRef.current = true
      window.api.cancelTranscribe()
    }
  }

  // Turn dropped/pasted File objects into attachments. Images are read into a
  // data URL for the thumbnail (and vision); every item keeps its on-disk path
  // when the OS provides one so the agent can operate on it via file tools.
  async function addFiles(files: File[]): Promise<void> {
    // Reading an image is async; the files belong to the session they were dropped in.
    const id = sessionId
    const next: MessageAttachment[] = []
    for (const file of files) {
      const path = window.api.getPathForFile(file) || undefined
      const isImage = file.type.startsWith('image/')
      let dataUrl: string | undefined
      if (isImage) {
        try {
          dataUrl = await readFileAsDataUrl(file)
        } catch {
          // Unreadable image , skip its preview but still attach by path below.
        }
      }
      // Skip items we can neither read nor reference (nothing useful to send).
      if (!path && !dataUrl) continue
      next.push({
        name: file.name || (isImage ? 'pasted-image.png' : 'attachment'),
        kind: isImage ? 'image' : 'file',
        path,
        dataUrl,
        mimeType: file.type || undefined,
        size: file.size
      })
    }
    if (next.length > 0) setAttachments((a) => [...a, ...next], id)
  }

  function removeAttachment(index: number): void {
    setAttachments((a) => a.filter((_, i) => i !== index))
  }

  // Send the composer's text into the running turn. 'interrupt' also aborts the
  // model call in flight so the agent reacts right away; 'followup' holds the
  // message until the agent has nothing left to do; 'step' applies it after the
  // current step.
  async function influence(mode: InfluenceMode): Promise<void> {
    const text = input.trim()
    const atts = attachments
    if ((!text && atts.length === 0) || !busy) return
    setShowQueueMenu(false)
    setFollow(true)
    const id = sessionId
    const item: QueuedInfluence = {
      id: crypto.randomUUID(),
      text,
      attachments: atts.length > 0 ? atts : undefined,
      content: buildUserContent(text, atts, fsRoots),
      mode
    }
    dispatch({ type: 'influence_queued', sessionId: id, item })
    let accepted = false
    try {
      accepted = await window.api.influenceMessage(id, item.id, item.content, mode)
    } catch {
      // Treated like a rejection below.
    }
    // Hand it back to the composer so nothing the user typed is lost.
    if (!accepted) dispatch({ type: 'influence_restored', sessionId: id, ids: [item.id] })
  }

  // The "/query" being typed, when it matches at least one enabled recipe. Not
  // offered when steering a busy agent or browsing earlier messages.
  const slashToken = busy || recalling ? null : findSlashToken(input, caret)
  const slashMatches =
    slashToken && slashToken.start !== slashDismissedAt ? matchRecipes(recipes, slashToken.query) : []
  const slashOpen = slashToken !== null && slashMatches.length > 0
  const slashActive = Math.min(slashIndex, Math.max(slashMatches.length - 1, 0))

  function trackCaret(el: HTMLTextAreaElement): void {
    setCaret(el.selectionStart)
    setSlashIndex(0)
  }

  // Same effect as ticking the recipe in the book-button list, minus the "/query".
  function pickSlashRecipe(recipe: Recipe): void {
    if (!slashToken) return
    const next = removeSlashToken(input, slashToken)
    setAttachedRecipeIds((ids) => (ids.includes(recipe.id) ? ids : [...ids, recipe.id]))
    setInput(next.text)
    setCaret(next.caret)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.setSelectionRange(next.caret, next.caret)
    })
  }

  // After a turn ended early (step limit, repeated calls, ...) one click carries on.
  // Offered only while the composer is empty, so it never competes with a message
  // the user is writing.
  const canContinue =
    !busy &&
    active.endReason !== null &&
    CONTINUABLE_REASONS.includes(active.endReason) &&
    input.trim() === '' &&
    attachments.length === 0

  async function send(): Promise<void> {
    if (!busy && attachments.length === 0 && attachedRecipeIds.length === 0) {
      const command = input.trim()
      if (command === '/compact' || command === '/model') {
        setInput('')
        if (command === '/model') setActivePanel('models')
        else await compactNow()
        return
      }
    }
    await sendText(input.trim())
  }

  // Sends `text` (the trimmed input, or a canned message) together with the
  // composer's attachments and attached recipes. `change` sets the chat's mode or
  // plan for this turn and after.
  async function sendText(
    text: string,
    change: Partial<Pick<SessionRuntime, 'mode' | 'plan'>> = {}
  ): Promise<void> {
    const atts = attachments
    const attached = recipes.filter((r) => r.enabled && attachedRecipeIds.includes(r.id))
    if ((!text && atts.length === 0) || busy) return
    // The turn belongs to this session for good: its events are routed back by id,
    // so switching to another session while it runs changes nothing about it.
    const id = sessionId
    const mode = change.mode ?? active.mode
    const current = change.plan !== undefined ? change.plan : active.plan
    const turnPlan = current && current.status !== 'done' ? current : null
    setShowRecipePicker(false)
    setPlanExpanded(false)
    setFollow(true)

    // Attached recipes travel with the message (after what the user typed) so the
    // model follows them this turn and in later turns of the same conversation.
    const content = buildUserContent(text, atts, fsRoots)
    const appendix = buildRecipeAppendix(attached)
    const userContent: string | MessageContentPart[] = !appendix
      ? content
      : typeof content === 'string'
        ? content + appendix
        : content.map((part, i) =>
            i === content.findIndex((p) => p.type === 'text') && part.type === 'text'
              ? { ...part, text: part.text + appendix }
              : part
          )
    const userMsg: ChatMessage = { role: 'user', content: userContent }
    const nextHistory = [...history, userMsg]
    const userEntry: Entry = {
      kind: 'user',
      text,
      attachments: atts.length > 0 ? atts : undefined,
      recipes: attached.length > 0 ? attached.map((r) => r.name) : undefined
    }
    // Starts the turn: adds the message, locks the session and clears its composer.
    // An unfinished plan stays with the chat.
    patchSession(id, (s) => ({ ...s, mode, plan: turnPlan }))
    dispatch({ type: 'turn_started', sessionId: id, message: userMsg, entry: userEntry })
    // A brand-new session is saved now rather than when its first turn settles, so
    // it is already in History (and can be switched back to) while it runs.
    if (savedRevisionRef.current[id] === undefined) {
      persist({ ...active, mode, plan: turnPlan, history: nextHistory, entries: [...entries, userEntry] })
    }

    try {
      await window.api.sendMessage(id, nextHistory, { mode, permissionMode, plan: turnPlan })
    } catch (err) {
      dispatch({ type: 'turn_failed', sessionId: id, message: String(err) })
    }
  }

  // While the model is actively streaming its chain-of-thought, hide the playful
  // "Working" phrase , the reasoning panel is the live indicator. It returns once
  // the thought finishes (or when there's no reasoning at all).
  const lastEntry = entries[entries.length - 1]
  const reasoningActive = lastEntry?.kind === 'reasoning' && !!lastEntry.streaming

  // What the other sessions are up to, for the History button's badge: work that
  // is still running, waiting on the user, or finished while they were elsewhere.
  const others = otherSessions(store)
  const othersCount = others.running + others['needs-input'] + others.unseen
  const othersSummary = [
    others['needs-input'] > 0 && `${others['needs-input']} waiting for you`,
    others.running > 0 && `${others.running} running`,
    others.unseen > 0 && `${others.unseen} finished`
  ]
    .filter(Boolean)
    .join(', ')

  useEffect(() => {
    function onChatShortcut(event: KeyboardEvent): void {
      if (
        event.defaultPrevented || event.isComposing || event.repeat ||
        !(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey
      ) return
      const key = event.key.toLowerCase()
      if (key === 'n' || event.code === 'KeyN') {
        event.preventDefault()
        closePanel()
        newSession()
      } else if (key === 'f' || event.code === 'KeyF') {
        event.preventDefault()
        setActivePanel('history')
        historySearchRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onChatShortcut)
    return () => document.removeEventListener('keydown', onChatShortcut)
  })

  return (
    <div
      className={`app chat-size-${textSize}`}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return
        if (event.key === 'Escape' && !activePanel && (busy || transcribing)) {
          event.preventDefault()
          stop()
        }
      }}
    >
      <header className="topbar">
        <span className="brand">
          <svg
            className="brand-logo"
            viewBox="0 0 64 64"
            xmlns="http://www.w3.org/2000/svg"
            role="img"
            aria-label="Lemonade Stand logo"
          >
            <rect className="logo-base" x="4" y="4" width="56" height="56" rx="14" />
            <path d="M4 18 H60 V24 H4 Z" fill="#5aa14e" />
            <path
              d="M12 18 V24 M24 18 V24 M36 18 V24 M48 18 V24"
              stroke="#ffffff"
              strokeWidth="4"
            />
            <path
              d="M20 31 V50 H31"
              fill="none"
              stroke="#1a1a1e"
              strokeWidth="5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M46 35 C46 31 36 31 36 36 C36 40 46 40 46 45 C46 50 36 50 36 46"
              fill="none"
              stroke="#1a1a1e"
              strokeWidth="5"
              strokeLinecap="round"
            />
          </svg>
          Lemonade Stand
          <div className="brand-menu-wrap" ref={menuPanelRef}>
            <button
              className="hamburger-btn"
              onClick={() => togglePanel('menu')}
              title="Menu"
              aria-label="Open menu"
              aria-expanded={activePanel === 'menu'}
            >
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <path
                  d="M2 4 H14 M2 8 H14 M2 12 H14"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </button>
            {releaseStatus.update && (
              <button className="continue-chip" onClick={() => setActivePanel('help')}>
                Update {releaseStatus.update} available
              </button>
            )}
            {activePanel === 'menu' && (
              <div className="brand-menu-popover" role="menu">
                <span className="brand-menu-label">Theme</span>
                <button
                  className={`brand-menu-item ${theme === 'light' ? 'active' : ''}`}
                  onClick={() => {
                    setTheme('light')
                    closePanel()
                  }}
                  role="menuitemradio"
                  aria-checked={theme === 'light'}
                >
                  <SunIcon /> Light
                </button>
                <button
                  className={`brand-menu-item ${theme === 'dark' ? 'active' : ''}`}
                  onClick={() => {
                    setTheme('dark')
                    closePanel()
                  }}
                  role="menuitemradio"
                  aria-checked={theme === 'dark'}
                >
                  <MoonIcon /> Dark
                </button>
                <div className="brand-menu-divider" />
                <button
                  className="brand-menu-item"
                  onClick={openMonitoring}
                  role="menuitem"
                  title="Live resource usage and inference speed"
                >
                  <ChartBarIcon /> Monitoring
                </button>
                <div className="brand-menu-divider" />
                <span className="brand-menu-label">Logs</span>
                <button
                  className="brand-menu-item"
                  onClick={() => setActivePanel('serverlogs')}
                  role="menuitem"
                  title="Live output from the Lemonade server"
                >
                  <ServerIcon /> Lemonade Server logs
                </button>
                <button
                  className="brand-menu-item"
                  onClick={() => setActivePanel('applogs')}
                  role="menuitem"
                  title="What Lemonade Stand itself has been doing"
                >
                  <DocumentTextIcon /> Lemonade Stand logs
                </button>
                <div className="brand-menu-divider" />
                <button className="brand-menu-item" role="menuitem" onClick={() => setActivePanel('help')}>
                  <BookOpenIcon /> Help &amp; preferences {releaseStatus.update && <span>• {releaseStatus.update}</span>}
                </button>
                <div className="brand-menu-divider" />
                <div className="brand-menu-version">
                  {version ? `Lemonade Stand ${version}` : 'Lemonade Stand'}
                </div>
              </div>
            )}
          </div>
        </span>
        <div className="topbar-center">
          <div className="session-seg">
            <button
              className="session-seg-btn primary"
              onClick={newSession}
              title="Start a new chat. This one is saved, and keeps running if it is still working"
            >
              <PlusIcon /> New Session
            </button>
            <button
              className="session-seg-btn"
              onClick={() => setActivePanel('history')}
              title={
                othersSummary
                  ? `Browse and continue past conversations (${othersSummary})`
                  : 'Browse and continue past conversations'
              }
            >
              <ClockIcon /> History
              {othersCount > 0 && (
                <span
                  className={`tools-badge ${others['needs-input'] > 0 ? 'attention' : ''}`}
                  aria-label={othersSummary}
                >
                  {othersCount}
                </span>
              )}
            </button>
          </div>
        </div>
        <div className="topbar-right">
          <button
            className="pantry-toggle"
            onClick={() => setActivePanel('recipes')}
            title="Open Recipes , saved step-by-step procedures the agent can follow for repeatable tasks"
          >
            <BookOpenIcon /> Recipes
            {recipes.filter((r) => r.enabled).length > 0 && (
              <span
                className="tools-badge"
                title={`${recipes.filter((r) => r.enabled).length} active recipe(s)`}
              >
                {recipes.filter((r) => r.enabled).length}
              </span>
            )}
          </button>
          <button
            className="pantry-toggle"
            onClick={() => setActivePanel('pitchers')}
            title="Open Pitchers , scheduled tasks poured fresh on a timer or when the app opens"
          >
            <PitcherIcon /> Pitchers
            {pitchers.filter((p) => p.enabled).length > 0 && (
              <span
                className="tools-badge"
                title={`${pitchers.filter((p) => p.enabled).length} active Pitcher(s)`}
              >
                {pitchers.filter((p) => p.enabled).length}
              </span>
            )}
          </button>
          <button
            className="pantry-toggle pantry-toggle-primary"
            onClick={() => setActivePanel('pantry')}
            title={`Open the Pantry , stock tools & skills (${tools.length} tool${
              tools.length === 1 ? '' : 's'
            } connected)`}
          >
            <ArchiveBoxIcon /> Pantry
            <span className="tools-badge" title={`${tools.length} tool${tools.length === 1 ? '' : 's'} connected`}>
              {tools.length}
            </span>
          </button>
          <button
            className="pantry-toggle"
            onClick={() => setShowNapkinCreator(true)}
            title="Create a napkin artifact"
            aria-label="Create napkin"
          >
            <DocumentPlusIcon />
          </button>
          <div className="window-controls">
            <button
              className="win-btn"
              onClick={() => window.api.minimizeWindow()}
              title="Minimize"
              aria-label="Minimize"
            >
              <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
                <path d="M0 5 H10" stroke="currentColor" strokeWidth="1" />
              </svg>
            </button>
            <button
              className="win-btn"
              onClick={() => window.api.toggleMaximizeWindow()}
              title="Maximize"
              aria-label="Maximize"
            >
              <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
                <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" />
              </svg>
            </button>
            <button
              className="win-btn win-close"
              onClick={() => window.api.closeWindow()}
              title="Close"
              aria-label="Close"
            >
              <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
                <path d="M0 0 L10 10 M10 0 L0 10" stroke="currentColor" strokeWidth="1" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      <div className="stage">
        <div className="chat-col">
          <div className="transcript" ref={scrollRef} onScroll={onTranscriptScroll}>
        {entries.length === 0 && (
          <div className="empty">
            <h1>What can I do for you?</h1>
            <div className="starter-tasks">
              {EXAMPLE_TASKS.map(({ Icon, label, prompt }) => (
                <button key={label} className="starter-chip" title={prompt} onClick={() => {
                  setInput(prompt)
                  inputRef.current?.focus()
                }}>
                  <Icon />
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
        {entries.map((entry, i) => (
          <Line key={i} entry={entry} onOpenNapkin={setNapkin} />
        ))}
        {active.saveError && (
          <div className="line warning" role="alert">
            Could not save this conversation: {active.saveError}{' '}
            <button className="continue-chip" disabled={busy} onClick={() => persist(active)}>
              Retry save
            </button>
          </div>
        )}

        {(busy || transcribing) && !reasoningActive && (
          <div className="thinking" aria-live="polite">
            <MonogramIcon
              key={thinkingTick}
              className="thinking-mark"
              onAnimationEnd={(e) => {
                if (e.animationName === 'monogram-fade') nextThinkingPhrase()
              }}
            />
            <span className="thinking-text shimmer">{thinkingPhrase || 'Working'}</span>
          </div>
        )}

        {approvals.map((p) => (
          <div key={p.id} className="approval">
            <div className="approval-head">
              Allow <span className="approval-tool">{p.server} → {p.tool}</span> to run?
            </div>
            {p.filePreview && (
              <details className="approval-file-preview" open>
                <summary>Review changes to {p.filePreview.path}</summary>
                <pre className="file-diff">{p.filePreview.diff}</pre>
                {p.filePreview.warning && <div className="approval-hint">{p.filePreview.warning}</div>}
              </details>
            )}
            {p.mutationWarning && <div className="approval-hint">{p.mutationWarning}</div>}
            {p.explicit && <div className="approval-hint">This path may contain secrets. Allow only if you intended the model to access it.</div>}
            <pre className="approval-args">{JSON.stringify(p.args, null, 2)}</pre>
            {!p.explicit && permissionMode === 'ask-per-tool' && (
              <div className="approval-hint">
                Allowing {p.server} for this chat covers all of its functions.
              </div>
            )}
            <div className="approval-actions">
              <button className="ok" onClick={() => decide(p.id, 'approve')}>
                Allow once
              </button>
              {!p.explicit && (permissionMode === 'ask-per-tool' ? (
                <button className="always" onClick={() => decide(p.id, 'always-server')}>
                  Allow {p.server} for this chat
                </button>
              ) : (
                <button className="always" onClick={() => decide(p.id, 'always')}>
                  Always allow in this chat
                </button>
              ))}
              <button className="deny" onClick={() => decide(p.id, 'deny')}>
                Deny
              </button>
            </div>
          </div>
        ))}

        {stepLimit && (
          <div className="approval">
            <div className="approval-head">
              {`The agent has run ${stepLimit.steps} steps without finishing${
                plan
                  ? ` (${plan.steps.filter((s) => s.status === 'completed').length} of ${plan.steps.length} plan steps done)`
                  : ''
              }. Keep going?`}
            </div>
            <div className="approval-actions">
              <button className="ok" onClick={() => decideContinue(true)}>
                Continue
              </button>
              <button className="deny" onClick={() => decideContinue(false)}>
                Stop
              </button>
            </div>
          </div>
        )}

        {planApproval && (
          <div className="approval">
            <div className="approval-head">Carry out this plan?</div>
            {planApproval.plan.summary && <div className="approval-hint">{planApproval.plan.summary}</div>}
            <PlanSteps steps={planApproval.plan.steps} />
            <div className="approval-actions">
              <button className="ok" onClick={() => decidePlan('check-in')}>
                <CompassIcon /> Run with Check in
              </button>
              <button className="ok" onClick={() => decidePlan('hands-free')}>
                <BoltIcon /> Run Hands-free
              </button>
              <button className="deny" onClick={() => decidePlan(null)}>
                Keep planning
              </button>
            </div>
          </div>
        )}
      </div>

      {!following && (
        <div className="jump-latest">
          <button onClick={jumpToLatest}>
            {/* An unseen prompt would leave the agent waiting, so say so. */}
            <ArrowDownIcon />{' '}
            {approvals.length > 0 || stepLimit || planApproval ? 'Waiting for your answer' : 'Jump to latest'}
          </button>
        </div>
      )}

      {runningPitchers.length > 0 && (
        <PourBar
          pitchers={pitchers}
          runningIds={runningPitchers}
          onStop={(id) => window.api.cancelPitcher(id)}
          onManage={() => setActivePanel('pitchers')}
        />
      )}

      {plan && (
        <PlanBar
          plan={plan}
          needsApproval={mode === 'plan' || plan.status === 'draft'}
          showActions={!busy && plan.status !== 'done'}
          // A plan button sends its own message, which would drop a half-typed one.
          blocked={input.trim() !== '' || attachments.length > 0}
          onRun={runPlan}
          onContinue={continueWork}
          onDiscard={() => patchSession(sessionId, (s) => ({ ...s, plan: null }))}
          expanded={planExpanded}
          onToggle={() => setPlanExpanded((v) => !v)}
        />
      )}

      <div className="continue-row">
        <div className="mode-control" ref={modePanelRef}>
          <button
            className="permissions-toggle"
            onClick={() => togglePanel('mode')}
            disabled={busy}
            aria-expanded={activePanel === 'mode'}
            aria-haspopup="menu"
            title={`${agentMode.name}: ${agentMode.description}`}
          >
            <agentMode.Icon />
            {agentMode.name}
            <ChevronUpIcon />
          </button>
          {activePanel === 'mode' && (
            <div className="permissions-pop" role="menu" aria-label="Agent mode">
              <div className="permissions-pop-head">Mode for this chat</div>
              {AGENT_MODES.map((option) => (
                <button
                  key={option.mode}
                  className={`permissions-option ${option.mode === mode ? 'active' : ''}`}
                  role="menuitemradio"
                  aria-checked={option.mode === mode}
                  onClick={() => chooseAgentMode(option.mode)}
                >
                  <option.Icon />
                  <span className="permissions-option-text">
                    <span className="permissions-option-name">{option.name}</span>
                    <span className="permissions-option-desc">{option.description}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        {canContinue && (
          <button
            className="continue-chip"
            onClick={continueWork}
            title="Ask the agent to carry on from where it stopped"
          >
            Continue
          </button>
        )}
      </div>

      <div
        className={`composer ${busy || transcribing ? 'working' : ''} ${dragOver ? 'dragover' : ''}`}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault()
            setDragOver(true)
          }
        }}
        onDragLeave={(e) => {
          // Ignore leaves bubbling up from child elements; only clear when the
          // pointer actually leaves the composer.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
        }}
        onDrop={(e) => {
          e.preventDefault()
          setDragOver(false)
          const files = Array.from(e.dataTransfer?.files ?? [])
          if (files.length > 0) void addFiles(files)
        }}
      >
        {queuedInfluences.length > 0 && (
          <div className="queued-influences">
            {queuedInfluences.map((q) => (
              <div key={q.id} className="queued-influence" title={q.text}>
                <span className="queued-influence-tag">
                  {q.mode === 'interrupt' ? <><BoltIcon /> Interrupting</>
                    : q.mode === 'followup' ? <><ClockIcon /> After done</>
                      : 'Queued'}
                </span>
                <span className="queued-influence-text">
                  {q.text || `(${q.attachments?.length ?? 0} attachment)`}
                </span>
              </div>
            ))}
          </div>
        )}
        {attachments.length > 0 && (
          <div className="attachments">
            {attachments.map((att, i) => (
              <div key={i} className={`attachment ${att.kind}`} title={att.path ?? att.name}>
                {att.kind === 'image' && att.dataUrl ? (
                  <img className="attachment-thumb" src={att.dataUrl} alt={att.name} />
                ) : (
                  <span className="attachment-icon" aria-hidden="true">
                    <PaperClipIcon />
                  </span>
                )}
                <span className="attachment-name">{att.name}</span>
                <button
                  className="attachment-remove"
                  onClick={() => removeAttachment(i)}
                  aria-label={`Remove ${att.name}`}
                  title="Remove"
                >
                  <XMarkIcon />
                </button>
              </div>
            ))}
          </div>
        )}
        {attachedRecipeIds.length > 0 && (
          <div className="attachments">
            {recipes
              .filter((r) => attachedRecipeIds.includes(r.id))
              .map((r) => (
                <div key={r.id} className="attachment recipe-chip" title={r.description || r.name}>
                  <span className="attachment-icon" aria-hidden="true">
                    <BookOpenIcon />
                  </span>
                  <span className="attachment-name">{r.name}</span>
                  <button
                    className="attachment-remove"
                    onClick={() =>
                      setAttachedRecipeIds((ids) => ids.filter((id) => id !== r.id))
                    }
                    aria-label={`Remove recipe ${r.name}`}
                    title="Remove"
                  >
                    <XMarkIcon />
                  </button>
                </div>
              ))}
          </div>
        )}
        {slashOpen && (
          <div className="recipe-picker" role="listbox" aria-label="Recipes">
            {slashMatches.map((r, i) => (
              <button
                key={r.id}
                type="button"
                role="option"
                aria-selected={i === slashActive}
                className={`recipe-slash-item${i === slashActive ? ' active' : ''}`}
                title={r.description}
                onMouseDown={(e) => {
                  e.preventDefault()
                  pickSlashRecipe(r)
                }}
                onMouseEnter={() => setSlashIndex(i)}
              >
                <BookOpenIcon />
                <span className="pitcher-tool-name">{r.name}</span>
                {r.description && <span className="recipe-slash-desc">{r.description}</span>}
              </button>
            ))}
          </div>
        )}
        {showRecipePicker && (
          <div className="recipe-picker" role="listbox" aria-label="Attach recipes">
            {recipes.filter((r) => r.enabled).length === 0 ? (
              <div className="empty">
                No enabled recipes yet.{' '}
                <button className="recipe-link" onClick={() => setActivePanel('recipes')}>
                  Create one
                </button>
              </div>
            ) : (
              recipes
                .filter((r) => r.enabled)
                .map((r) => (
                  <label key={r.id} className="pitcher-tool recipe-picker-item" title={r.description}>
                    <input
                      type="checkbox"
                      checked={attachedRecipeIds.includes(r.id)}
                      onChange={() =>
                        setAttachedRecipeIds((ids) =>
                          ids.includes(r.id) ? ids.filter((id) => id !== r.id) : [...ids, r.id]
                        )
                      }
                    />
                    <span className="pitcher-tool-name">{r.name}</span>
                  </label>
                ))
            )}
          </div>
        )}
        <div className="composer-row">
        <button
          className={`mic-btn recipe-btn ${attachedRecipeIds.length > 0 ? 'active' : ''}`}
          onClick={() => setShowRecipePicker((v) => !v)}
          disabled={busy}
          aria-label="Attach recipes"
          title="Attach recipes to this message"
        >
          <BookOpenIcon />
        </button>
        <textarea
          ref={inputRef}
          value={input}
          placeholder={
            recording
              ? 'Listening… click the mic again to stop'
              : transcribing
                ? 'Transcribing your audio…'
                : busy
                  ? 'Influence the agent… Enter after this step · Ctrl+Enter interrupts now · Alt+Enter when it is done'
                  : 'What do you need help with?'
          }
          onChange={(e) => {
            setInput(e.target.value)
            trackCaret(e.target)
          }}
          onSelect={(e) => {
            if (e.currentTarget.selectionStart !== caret) trackCaret(e.currentTarget)
          }}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData?.items ?? [])
              .filter((it) => it.kind === 'file')
              .map((it) => it.getAsFile())
              .filter((f): f is File => !!f)
            if (files.length > 0) {
              e.preventDefault()
              void addFiles(files)
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (!busy && e.key === 'Enter' && !e.shiftKey && ['/compact', '/model'].includes(input.trim()) &&
              attachments.length === 0 && attachedRecipeIds.length === 0) {
              e.preventDefault()
              void send()
              return
            }
            if (slashOpen) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const n = slashMatches.length
                setSlashIndex((slashActive + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
                return
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault()
                pickSlashRecipe(slashMatches[slashActive])
                return
              }
              if (e.key === 'Escape' && slashToken) {
                e.preventDefault()
                e.stopPropagation()
                setSlashDismissedAt(slashToken.start)
                return
              }
            }
            if (
              (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
              !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
              !busy && !recording && !transcribing &&
              (recalling
                ? e.currentTarget.selectionStart === e.currentTarget.textLength
                : !input && e.key === 'ArrowUp')
            ) {
              e.preventDefault()
              dispatch({ type: 'recall_message', sessionId, direction: e.key === 'ArrowUp' ? 'older' : 'newer' })
              return
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              if (busy) {
                void influence(e.altKey ? 'followup' : e.ctrlKey || e.metaKey ? 'interrupt' : 'step')
              } else void send()
            }
          }}
        />
        <button
          className={`mic-btn ${recording ? 'recording' : ''}`}
          onClick={toggleRecording}
          disabled={busy || transcribing}
          aria-label={recording ? 'Stop recording' : 'Speak your message'}
          title={
            recording
              ? 'Stop recording'
              : transcribing
                ? 'Transcribing…'
                : 'Speak your message'
          }
        >
          <MicrophoneIcon />
        </button>
        {busy && (input.trim() || attachments.length > 0) && (
          <>
            <span className="influence-wrap" ref={queueMenuRef}>
              <button
                className="send-btn influence-btn"
                onClick={() => {
                  // The press that opened the menu also ends in a click; ignore that one.
                  if (queueHoldFired.current) queueHoldFired.current = false
                  else void influence('step')
                }}
                onPointerDown={startQueueHold}
                onPointerUp={cancelQueueHold}
                onPointerLeave={cancelQueueHold}
                onPointerCancel={cancelQueueHold}
                onContextMenu={(e) => e.preventDefault()}
                aria-label="Influence after this step"
                aria-haspopup="menu"
                aria-expanded={showQueueMenu}
                title="Influence: the agent picks this up after its current step (Enter). Hold for more options."
              >
                <ArrowUpIcon />
              </button>
              {showQueueMenu && (
                <div className="queue-menu" role="menu">
                  <button
                    className="queue-menu-item"
                    role="menuitem"
                    onClick={() => void influence('followup')}
                    title="Wait until the agent has finished everything, then send this as a follow-up (Alt+Enter)"
                  >
                    <ClockIcon /> Queue until done
                  </button>
                </div>
              )}
            </span>
            <button
              className="send-btn influence-btn interrupt"
              onClick={() => void influence('interrupt')}
              aria-label="Interrupt now"
              title="Interrupt now: cut short the current reply and apply this immediately (Ctrl+Enter)"
            >
              <BoltIcon />
            </button>
          </>
        )}
        {busy || transcribing ? (
          <button
            className="send-btn stop-btn"
            onClick={stop}
            aria-label="Stop"
            title="Stop"
          >
            <StopIcon />
          </button>
        ) : (
          <button
            className="send-btn"
            onClick={() => void send()}
            disabled={!input.trim() && attachments.length === 0}
            aria-label="Send"
            title="Send"
          >
            <ArrowUpIcon />
          </button>
        )}
        </div>
      </div>
        </div>
        {(napkin || napkinChoice) && (
          <NapkinPanel
            napkin={napkin}
            choice={napkinChoice}
            theme={theme}
            onChoose={chooseNapkin}
            onClose={() => setNapkin(null)}
            onOpenFolder={async (path) => {
              try {
                await window.api.openFolderInExplorer(path)
              } catch (err) {
                console.error('Failed to open folder:', err)
                const message = err instanceof Error ? err.message : String(err)
                window.alert(`Couldn't open folder:\n${path}\n\n${message}`)
              }
            }}
            isAutoCreated={Boolean(napkin?.folderPath)}
          />
        )}
        {showNapkinCreator && (
          <NapkinCreatorModal
            defaultTitle={currentTitle || 'Untitled'}
            onClose={() => setShowNapkinCreator(false)}
            onCreateNapkin={(napkin) => {
              setNapkin(napkin)
              addEntry({ kind: 'napkin', napkin })
              setShowNapkinCreator(false)
            }}
          />
        )}
      </div>

      <footer className="statusbar">
        <div className="permissions-control" ref={permissionsPanelRef}>
          <button
            className={`permissions-toggle ${permission.tone}`}
            onClick={() => togglePanel('permissions')}
            aria-expanded={activePanel === 'permissions'}
            aria-haspopup="menu"
            title={`${permission.name}: ${permission.description}`}
          >
            <permission.Icon />
            <span className="statusbar-optional">{permission.name}</span>
            <span className="statusbar-compact">{permission.shortName}</span>
            <ChevronUpIcon />
          </button>
          {activePanel === 'permissions' && (
            <div className="permissions-pop" role="menu" aria-label="Permissions">
              <div className="permissions-pop-head">Permissions</div>
              {PERMISSION_MODES.map(({ mode, name, description, tone, Icon }) => (
                <button
                  key={mode}
                  className={`permissions-option ${tone} ${mode === permissionMode ? 'active' : ''}`}
                  role="menuitemradio"
                  aria-checked={mode === permissionMode}
                  onClick={() => choosePermissionMode(mode)}
                >
                  <Icon />
                  <span className="permissions-option-text">
                    <span className="permissions-option-name">{name}</span>
                    <span className="permissions-option-desc">{description}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        {context !== null && (
          <div className="context-control statusbar-item" ref={contextPanelRef}>
            <button
              className="context-size"
              onClick={() => togglePanel('context')}
              title={
                `Model context window: ${context.contextSize.toLocaleString()} tokens` +
                (context.maxContextWindow
                  ? ` (max ${context.maxContextWindow.toLocaleString()})`
                  : '') +
                '\nClick to change'
              }
            >
              {context.contextSize.toLocaleString()} ctx <ChevronUpIcon />
            </button>
            {activePanel === 'context' && (
              <ContextEditor
                info={context}
                busy={contextBusy}
                error={contextError}
                onApply={applyContextSize}
                onClose={closePanel}
              />
            )}
          </div>
        )}
        {context !== null && (
          <div className="context-control statusbar-item" ref={replyCapPanelRef}>
            <button
              className="context-size"
              onClick={() => togglePanel('replycap')}
              title={
                (context.maxCompletionTokens > 0
                  ? `Reply capped at ${context.maxCompletionTokens.toLocaleString()} tokens`
                  : 'Reply length uncapped (server default)') +
                '\nBounds runaway reasoning. Click to change'
              }
            >
              {context.maxCompletionTokens > 0
                ? `${context.maxCompletionTokens.toLocaleString()} reply `
                : '∞ reply '}
              <ChevronUpIcon />
            </button>
            {activePanel === 'replycap' && (
              <ReplyCapEditor
                info={context}
                busy={contextBusy}
                error={contextError}
                onApply={applyReplyCap}
                onClose={closePanel}
              />
            )}
          </div>
        )}
        {breakdown !== null && (
          <div className="context-control statusbar-item" ref={usagePanelRef}>
            <ContextUsageBadge
              breakdown={breakdown}
              open={activePanel === 'usage'}
              onToggle={() => togglePanel('usage')}
            />
            {activePanel === 'usage' && (
              <ContextUsage
                breakdown={breakdown}
                compacting={compacting}
                canCompact={history.length > 0 && !busy}
                onCompact={() => void compactNow()}
              />
            )}
          </div>
        )}
        <button
          className={`statusbar-btn thinking-toggle ${thinking ? 'on' : ''}`}
          onClick={() => {
            window.api
              .setThinking(!thinking)
              .then(setThinking)
              .catch((err) => {
                addEntry({ kind: 'error', text: `Could not save the Thinking setting: ${String(err)}` }, sessionId)
              })
          }}
          aria-pressed={thinking}
          aria-label="Thinking"
          title={
            thinking
              ? 'Thinking is on: reasoning models think before answering. Click to turn off for faster, cheaper replies on simple tasks.'
              : 'Thinking is off: the model skips its reasoning phase. Click to turn on for harder tasks.'
          }
        >
          <LightBulbIcon /> <span className="statusbar-optional">Thinking</span>
        </button>
        <MonitorPill onOpen={openMonitoring} />
        <div className="statusbar-right">
          <div className="context-control statusbar-item server-connection" ref={connectionPanelRef}>
            <button
              className={`server-status ${serverStatus}`}
              onClick={() => togglePanel('connection')}
              title={
                (serverStatus === 'online'
                  ? 'Lemonade server is running'
                  : serverStatus === 'offline'
                    ? 'Lemonade server is unreachable , start lemond to chat'
                    : 'Checking Lemonade server…') + '\nClick to configure the connection'
              }
            >
              <span className="server-dot" />
              {serverStatus === 'online' ? (
                <span>
                  Server<span className="statusbar-optional"> online</span>
                </span>
              ) : serverStatus === 'offline' ? (
                'Server offline'
              ) : (
                'Checking…'
              )}
            </button>
            {activePanel === 'connection' && (
              <ConnectionEditor
                busy={connectionBusy}
                error={connectionError}
                onApply={applyConnection}
                onClose={closePanel}
              />
            )}
          </div>
          <div className="statusbar-item models-control" ref={modelsControlPanelRef}>
            <button
              className={`statusbar-btn ${
                downloadPercent != null ? 'is-downloading' : modelLoading ? 'is-loading' : ''
              }`}
              onClick={() => setActivePanel('models')}
              title={
                downloadPercent != null
                  ? `Downloading ${activeDownloads.length} model${activeDownloads.length > 1 ? 's' : ''}… ${downloadPercent}%`
                  : modelLoading
                    ? 'Loading a model into memory…'
                    : 'Choose the model the agent runs on' +
                      (context?.model ? ` (now ${context.model})` : '')
              }
            >
              <CpuChipIcon />{' '}
              <span className="statusbar-btn-label">
                Models
                {context?.model && (
                  <>
                    {' ('}
                    <span className="statusbar-optional">{context.model}</span>
                    <span className="statusbar-compact">{shortModelName(context.model)}</span>)
                  </>
                )}
              </span>
              {downloadPercent != null && (
                <span className="statusbar-tag"><ArrowDownTrayIcon /> {downloadPercent}%</span>
              )}
              {downloadPercent == null && modelLoading && (
                <span className="statusbar-tag">loading…</span>
              )}
              {downloadPercent != null && (
                <span className="statusbar-progress" style={{ width: `${downloadPercent}%` }} />
              )}
            </button>
            {/* When the server holds more than one model in memory, offer a
                count pill that opens a quick switch/unload popover. A single
                loaded model is the norm, so the pill stays hidden then. */}
            {loadedModels.length > 1 && (
              <button
                className="loaded-chip"
                onClick={() => togglePanel('loaded')}
                aria-expanded={activePanel === 'loaded'}
                title={`${loadedModels.length} models loaded in memory , click to switch or unload`}
              >
                {loadedModels.length}
                <span className="statusbar-optional"> loaded</span>
              </button>
            )}
            {activePanel === 'loaded' && (
              <LoadedModelsPopover
                models={loadedModels}
                activeId={context?.model}
                busyId={modelBusyId}
                onUse={(id) => void useLoadedModel(id)}
                onUnload={(id) => void unloadLoadedModel(id)}
                onManage={() => setActivePanel('models')}
                onClose={closePanel}
              />
            )}
          </div>
          <button
            className={`speak-toggle ${speaking ? 'stop-speaking' : speak ? 'on' : ''}`}
            onClick={() => (speaking ? stopSpeaking() : void toggleSpeak())}
            title={speaking ? 'Stop speaking' : speak ? 'Spoken replies on' : 'Spoken replies off'}
            aria-label={speaking ? 'Stop speaking' : speak ? 'Spoken replies on' : 'Spoken replies off'}
          >
            {speaking ? <StopSpeakingIcon /> : speak ? <SpeakerWaveIcon /> : <SpeakerXMarkIcon />}
          </button>
        </div>
      </footer>

      {activePanel === 'pantry' && (
        <Pantry
          onClose={closePanel}
          onChanged={() => {
            refreshTools()
            refreshFsRoots()
          }}
        />
      )}
      {activePanel === 'history' && (
        <History
          searchRef={historySearchRef}
          sessions={sessions}
          error={historyError}
          activeId={sessionId}
          statusOf={(id) => (store.byId[id] ? sessionStatus(store.byId[id]) : 'idle')}
          onOpen={openSession}
          onDelete={removeSession}
          onClear={clearHistory}
          onClose={closePanel}
        />
      )}
      {activePanel === 'help' && (
        <LocalHelp
          onClose={closePanel}
          textSize={textSize}
          setTextSize={setTextSize}
          reducedMotion={reducedMotion}
          setReducedMotion={setReducedMotion}
          updateChecks={updateChecks}
          setUpdateChecks={setUpdateChecks}
          releaseStatus={releaseStatus}
          onOpenModels={() => setActivePanel('models')}
          onOpenPantry={() => setActivePanel('pantry')}
        />
      )}
      {activePanel === 'recipes' && (
        <Recipes recipes={recipes} onChanged={updateRecipes} onClose={closePanel} />
      )}
      {activePanel === 'pitchers' && (
        <Pitchers
          pitchers={pitchers}
          tools={tools}
          recipes={recipes}
          runningIds={runningPitchers}
          onChanged={setPitchers}
          onOpenSession={openSession}
          onClose={closePanel}
        />
      )}
      {pitcherProposal && (
        <div className="pantry-overlay history-overlay" onClick={cancelProposedPitcher}>
          <aside className="pantry history-panel" onClick={(e) => e.stopPropagation()}>
            <header className="pantry-head">
              <div>
                <h2>
                  <PitcherIcon /> Review scheduled task
                </h2>
                <p className="pantry-sub">
                  The agent drafted this Pitcher and pre-selected the tools it needs. Review the
                  trigger and tools, then save it , nothing is scheduled until you do.
                </p>
              </div>
              <button
                className="pantry-close"
                onClick={cancelProposedPitcher}
                aria-label="Close"
                title="Close"
              >
                <XMarkIcon />
              </button>
            </header>
            <PitcherEditor
              key={pitcherProposal.id}
              initial={{
                id: crypto.randomUUID(),
                name: pitcherProposal.draft.name,
                enabled: true,
                prompt: pitcherProposal.draft.prompt,
                trigger: pitcherProposal.draft.trigger,
                output: pitcherProposal.draft.output,
                allowedTools: pitcherProposal.draft.allowedTools
              }}
              tools={tools}
              recipes={recipes}
              onCancel={cancelProposedPitcher}
              onSave={saveProposedPitcher}
            />
          </aside>
        </div>
      )}
      {activePanel === 'serverlogs' && <LogViewer source="server" onClose={closePanel} />}
      {activePanel === 'applogs' && <LogViewer source="app" onClose={closePanel} />}
      {activePanel === 'monitor' && (
        <MonitorPanel
          onClose={closePanel}
          onPopOut={(position) => {
            void window.api.popOutMonitor(position)
            closePanel()
          }}
          awaitingApproval={approvals.length > 0}
        />
      )}
      {activePanel === 'models' && (
        <Models
          onClose={closePanel}
          onChanged={() => {
            refreshContext()
            refreshModels()
          }}
          downloads={downloads}
          busyId={modelBusyId}
          setBusyId={setModelBusyId}
          onDownload={downloadModel}
          onCancelDownload={cancelModelDownload}
        />
      )}
    </div>
  )
}

// A popover for changing the model's runtime context window. Reloads the model
// on the server via /load, so applying can take a few seconds.
// The connection editor popover: lets the user point the app at their Lemonade
// server without touching env files. Prefilled with the currently active base
// URL / key, which it fetches on mount. Saving persists the choice in main and
// re-probes the server so the status pill updates immediately.
function ConnectionEditor({
  busy,
  error,
  onApply,
  onClose
}: {
  busy: boolean
  error: string | null
  onApply: (baseUrl: string, apiKey: string) => void
  onClose: () => void
}): JSX.Element {
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    window.api
      .getConnection()
      .then((c) => {
        setBaseUrl(c.baseUrl)
        setApiKey(c.apiKey)
      })
      .catch(() => {})
      .finally(() => setLoaded(true))
  }, [])

  const valid = /^https?:\/\/.+/i.test(baseUrl.trim())

  return (
    <div className="context-editor" role="dialog" aria-label="Configure Lemonade server">
      <div className="context-editor-head">
        <strong>Lemonade server</strong>
        <button className="context-editor-close" onClick={onClose} aria-label="Close">
          <XMarkIcon />
        </button>
      </div>
      <p className="context-editor-note">
        Point the app at your running <code>lemonade-server</code>. Use the OpenAI-compatible
        base URL, including the <code>/api/v1</code> prefix. Default port is <code>13305</code>.
      </p>
      <label className="conn-label">
        Base URL
        <input
          type="text"
          placeholder="http://localhost:13305/api/v1"
          value={baseUrl}
          disabled={busy || !loaded}
          spellCheck={false}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </label>
      <label className="conn-label">
        API key <span className="conn-optional">(optional)</span>
        <input
          type="password"
          placeholder="Only if lemond was started with a key"
          value={apiKey}
          disabled={busy || !loaded}
          spellCheck={false}
          onChange={(e) => setApiKey(e.target.value)}
        />
      </label>
      <div className="context-editor-row">
        <button
          className="context-apply"
          disabled={!valid || busy || !loaded}
          onClick={() => onApply(baseUrl, apiKey)}
        >
          {busy ? 'Connecting…' : 'Save & connect'}
        </button>
      </div>
      {!valid && loaded && (
        <p className="context-editor-err">Enter a full URL starting with http:// or https://.</p>
      )}
      {error && <p className="context-editor-err">{error}</p>}
      <ServerActivitySection />
    </div>
  )
}

// Live view of what the server is generating, plus a force stop. Works without a
// conversation on screen: a window reload clears the chat (and its Stop button)
// while the agent turn keeps the server busy, and this is the way back to idle.
function ServerActivitySection(): JSX.Element {
  const [activity, setActivity] = useState<ServerActivity | null>(null)
  const [stopping, setStopping] = useState(false)
  const [result, setResult] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    const poll = (): void => {
      window.api
        .getServerActivity()
        .then((a) => {
          if (active) setActivity(a)
        })
        .catch(() => {})
    }
    poll()
    const timer = setInterval(poll, 2000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])

  async function forceStop(): Promise<void> {
    setStopping(true)
    setResult(null)
    try {
      const { aborted, stillBusy } = await window.api.forceStop()
      const base = `Aborted ${aborted} request${aborted === 1 ? '' : 's'}.`
      setResult(
        stillBusy.length > 0
          ? `${base} ${stillBusy.join(', ')} still reports busy , another client may be driving it. Unload the model from Models to cut it off.`
          : `${base} The server is idle.`
      )
      setActivity(await window.api.getServerActivity())
    } catch (err) {
      setResult(`Force stop failed: ${String(err)}`)
    } finally {
      setStopping(false)
    }
  }

  const busy = activity?.busy ?? []
  return (
    <div className="server-activity">
      <div className="server-activity-row">
        <span className={`server-activity-state ${busy.length > 0 ? 'busy' : ''}`}>
          {activity === null
            ? 'Checking activity…'
            : !activity.online
              ? 'Server unreachable'
              : busy.length > 0
                ? `Generating: ${busy.map((b) => b.model).join(', ')}`
                : 'Idle'}
        </span>
        <button
          className="server-stop-btn"
          disabled={stopping || activity?.online === false}
          onClick={() => void forceStop()}
          title="Abort every inference request this app has open, even if the chat was cleared"
        >
          {stopping ? 'Stopping…' : 'Stop inference'}
        </button>
      </div>
      {result && <p className="context-editor-note">{result}</p>}
    </div>
  )
}

// Compact readable token count: 1234 -> 1.2K, 1_500_000 -> 1.5M.
function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`
  return String(n)
}

// The always-visible context-usage pill: a percent plus a thin fill bar that
// turns amber then red as the window fills. Clicking opens the breakdown.
function ContextUsageBadge({
  breakdown,
  open,
  onToggle
}: {
  breakdown: ContextBreakdown
  open: boolean
  onToggle: () => void
}): JSX.Element {
  const pct = breakdown.contextSize > 0
    ? Math.min(100, Math.round((breakdown.usedTokens / breakdown.contextSize) * 100))
    : 0
  const level = pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : 'ok'
  return (
    <button
      className={`context-usage-badge ${level} ${open ? 'open' : ''}`}
      onClick={onToggle}
      title={
        `Context used: ${breakdown.usedTokens.toLocaleString()} of ` +
        `${breakdown.contextSize.toLocaleString()} tokens (${pct}%)\nClick for a breakdown`
      }
    >
      <span className="context-usage-bar" aria-hidden="true">
        <span className="context-usage-fill" style={{ width: `${pct}%` }} />
      </span>
      {pct}%
    </button>
  )
}

// The breakdown popover, modeled on the reference indicator: a header total, a
// segmented bar, per-category rows grouped into System / User Context /
// Uncategorized, and a manual "Compact Conversation" action.
function ContextUsage({
  breakdown,
  compacting,
  canCompact,
  onCompact
}: {
  breakdown: ContextBreakdown
  compacting: boolean
  canCompact: boolean
  onCompact: () => void
}): JSX.Element {
  const { contextSize, usedTokens, categories } = breakdown
  // Guard against a missing/NaN reserve (e.g. an out-of-date backend that omits
  // the field) so it can never poison the gradient string or render as "NaN".
  const reserve = Number.isFinite(breakdown.reserve) ? breakdown.reserve : 0
  const pct = (n: number): number =>
    contextSize > 0 && Number.isFinite(n) ? Math.round((n / contextSize) * 1000) / 10 : 0
  const usedPct = contextSize > 0 ? Math.min(100, Math.round((usedTokens / contextSize) * 100)) : 0

  // Legend rows in draw order; the donut ring is built from the same list so
  // colours and proportions stay in sync.
  const items = [
    { key: 'system', label: 'System', color: 'var(--c-system)', tokens: categories.systemInstructions },
    { key: 'tools', label: 'Tools', color: 'var(--c-tools)', tokens: categories.toolDefinitions },
    { key: 'messages', label: 'Messages', color: 'var(--c-messages)', tokens: categories.messages },
    { key: 'results', label: 'Results', color: 'var(--c-results)', tokens: categories.toolResults },
    { key: 'other', label: 'Other', color: 'var(--c-other)', tokens: categories.other }
  ]

  // Build the conic-gradient ring: each category takes its share of the whole
  // window, followed by the hatched reserve slice, then the empty remainder.
  // `frac` guards non-finite inputs so a single bad value can't produce a
  // `NaN%` stop that would invalidate the whole gradient (and hide the ring).
  const frac = (n: number): number =>
    contextSize > 0 && Number.isFinite(n) ? Math.max(0, n / contextSize) : 0
  let acc = 0
  const stops: string[] = []
  for (const it of items) {
    const start = acc * 100
    acc += frac(it.tokens)
    stops.push(`${it.color} ${start}% ${acc * 100}%`)
  }
  const reserveStart = acc * 100
  acc += frac(reserve)
  const reserveEnd = acc * 100
  const ring =
    `conic-gradient(${stops.join(', ')}, ` +
    `var(--c-reserve) ${reserveStart}% ${reserveEnd}%, ` +
    `var(--border) ${reserveEnd}% 100%)`

  return (
    <div className="context-usage-pop usage-a" onClick={(e) => e.stopPropagation()}>
      <div className="usage-a-top">
        <div className="usage-donut" style={{ background: ring }}>
          <div className="usage-donut-hole">
            <b>{usedPct}%</b>
            <small>used</small>
          </div>
        </div>
        <div className="usage-a-meta">
          <div className="usage-a-big">
            {formatTokens(usedTokens)} / {formatTokens(contextSize)}
          </div>
          <div className="usage-a-sub">tokens in context</div>
          <div className="usage-a-sub">~{formatTokens(reserve)} reserved for reply</div>
        </div>
      </div>

      <div className="usage-a-legend">
        {items.map((it) => (
          <div className="usage-a-li" key={it.key}>
            <span className="usage-dot" style={{ background: it.color }} aria-hidden="true" />
            {it.label}
            <span className="usage-a-v">{pct(it.tokens)}%</span>
          </div>
        ))}
        <div className="usage-a-li">
          <span className="usage-dot seg-reserve" aria-hidden="true" />
          Reserved
          <span className="usage-a-v">{pct(reserve)}%</span>
        </div>
      </div>

      <button
        className="usage-compact"
        onClick={onCompact}
        disabled={!canCompact || compacting}
        title={
          canCompact
            ? 'Summarize older messages to reclaim context'
            : 'Nothing to compact yet'
        }
      >
        {compacting ? 'Compacting…' : 'Compact Conversation'}
      </button>
    </div>
  )
}

function ContextEditor({
  info,
  busy,
  error,
  onApply,
  onClose
}: {
  info: ContextInfo
  busy: boolean
  error: string | null
  onApply: (ctxSize: number) => void
  onClose: () => void
}): JSX.Element {
  // The model's advertised max is a *hint* for the loaded model, not a hard cap:
  // the server ultimately clamps or rejects a value it can't honor, and the
  // reported max isn't always present or accurate for every runtime.
  const max = info.maxContextWindow
  const [value, setValue] = useState(String(info.contextSize))

  // Common context sizes shown as quick picks. We don't filter these by the
  // model max , picks above it stay available and are flagged instead.
  const presets = [4096, 8192, 16384, 32768, 65536, 131072]

  const parsed = Number(value)
  // Only a sane lower bound is enforced; exceeding the model's max is allowed.
  const valid = Number.isFinite(parsed) && parsed >= 512
  const overMax = valid && max != null && parsed > max

  // Slider bounds. The slider is a quick way to push toward the model's max, so
  // its ceiling is that max when known, else the largest preset as a fallback.
  const sliderMax = max ?? 131072
  const sliderVal = Math.min(Math.max(valid ? parsed : 512, 512), sliderMax)
  const fillPct = Math.round(((sliderVal - 512) / Math.max(sliderMax - 512, 1)) * 100)
  const fmt = (n: number): string => (n >= 1024 ? `${Math.round(n / 1024)}K` : String(n))

  return (
    <div className="context-editor" role="dialog" aria-label="Change context size">
      <div className="context-editor-head">
        <strong>Context window</strong>
        <button className="context-editor-close" onClick={onClose} aria-label="Close">
          <XMarkIcon />
        </button>
      </div>
      <p className="context-editor-note">
        Reload <code>{info.model}</code> with a new runtime context size.
        {info.source === 'override' ? ' A configured override currently pins the budget.' : ''}
      </p>
      {max != null && (
        <div className="context-max-chip">
          <span className="context-max-icon" aria-hidden="true">
            <InformationCircleIcon />
          </span>
          <span className="context-max-text">
            Selected model’s max is <strong>{max.toLocaleString()}</strong> tokens
          </span>
          <button
            className="context-max-use"
            disabled={busy || parsed === max}
            onClick={() => setValue(String(max))}
          >
            Use max
          </button>
        </div>
      )}
      <div className="context-presets">
        {presets.map((p) => (
          <button
            key={p}
            className={
              (Number(value) === p ? 'active' : '') + (max != null && p > max ? ' over-max' : '')
            }
            disabled={busy}
            title={max != null && p > max ? `Above model max (${max.toLocaleString()})` : undefined}
            onClick={() => setValue(String(p))}
          >
            {p >= 1024 ? `${p / 1024}K` : p}
          </button>
        ))}
      </div>
      <div className="context-slider-row">
        <input
          type="range"
          className={'context-slider' + (overMax ? ' over-max' : '')}
          min={512}
          max={sliderMax}
          step={512}
          value={sliderVal}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
          style={{ '--fill': `${fillPct}%` } as React.CSSProperties}
          aria-label="Context size slider"
        />
        <div className="context-slider-scale">
          <span>512</span>
          <span>{fmt(sliderMax)}</span>
        </div>
      </div>
      <div className="context-editor-row">
        <input
          type="number"
          min={512}
          step={512}
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
        />
        <button
          className="context-apply"
          disabled={!valid || busy || parsed === info.contextSize}
          onClick={() => onApply(parsed)}
        >
          {busy ? 'Reloading…' : 'Apply'}
        </button>
      </div>
      {!valid && <p className="context-editor-err">Enter a value of at least 512 tokens.</p>}
      {overMax && (
        <p className="context-editor-hint">
          <span className="context-editor-hint-icon" aria-hidden="true">
            <ExclamationTriangleIcon />
          </span>
          Above the model’s advertised max ({max!.toLocaleString()}). The server may clamp it or
          fail to load.
        </p>
      )}
      {error && <p className="context-editor-err">{error}</p>}
    </div>
  )
}

// Compact popover to set the reply-length cap (max_completion_tokens). Unlike
// the context editor this doesn't reload the model , it just changes the value
// sent on the next completion , so it applies instantly. Bounds runaway
// reasoning: a small local model that ruminates can't generate until it fills
// the whole context window. 0 (Off) leaves the reply uncapped.
function ReplyCapEditor({
  info,
  busy,
  error,
  onApply,
  onClose
}: {
  info: ContextInfo
  busy: boolean
  error: string | null
  onApply: (tokens: number) => void
  onClose: () => void
}): JSX.Element {
  const [value, setValue] = useState(String(info.maxCompletionTokens))

  // Common caps. 0 disables the cap (uncapped, server default).
  const presets = [0, 512, 1024, 2048, 4096, 8192]

  const parsed = Number(value)
  // 0 is valid (uncapped); otherwise require a sane minimum so a reply can't be
  // truncated to uselessness.
  const valid = Number.isFinite(parsed) && parsed >= 0 && (parsed === 0 || parsed >= 128)
  const label = (n: number): string => (n === 0 ? 'Off' : n >= 1024 ? `${n / 1024}K` : String(n))

  return (
    <div className="context-editor" role="dialog" aria-label="Change reply length cap">
      <div className="context-editor-head">
        <strong>Reply length cap</strong>
        <button className="context-editor-close" onClick={onClose} aria-label="Close">
          <XMarkIcon />
        </button>
      </div>
      <p className="context-editor-note">
        Maximum tokens the model may produce per reply (
        <code>max_completion_tokens</code>). Bounds runaway reasoning on small
        models. <strong>Off</strong> uses the server default.
      </p>
      <div className="context-presets">
        {presets.map((p) => (
          <button
            key={p}
            className={Number(value) === p ? 'active' : ''}
            disabled={busy}
            onClick={() => setValue(String(p))}
          >
            {label(p)}
          </button>
        ))}
      </div>
      <div className="context-editor-row">
        <input
          type="number"
          min={0}
          step={128}
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
        />
        <button
          className="context-apply"
          disabled={!valid || busy || parsed === info.maxCompletionTokens}
          onClick={() => onApply(parsed)}
        >
          {busy ? 'Saving…' : 'Apply'}
        </button>
      </div>
      {!valid && (
        <p className="context-editor-err">Enter 0 (Off) or at least 128 tokens.</p>
      )}
      {info.maxCompletionTokens > 0 && info.maxCompletionTokens >= info.contextSize && (
        <p className="context-editor-hint">
          <span className="context-editor-hint-icon" aria-hidden="true">
            <ExclamationTriangleIcon />
          </span>
          The cap is as large as the context window, so it won’t bound the reply
          in practice.
        </p>
      )}
      {error && <p className="context-editor-err">{error}</p>}
    </div>
  )
}

// The conversation-history slide-over (left side): lists saved conversations
// newest-first and lets the user reopen one to continue it, or delete it. The
// currently open conversation is marked so it's clear what's live, and a session
// that is still running (or waiting on the user, or finished while they were
// elsewhere) says so.
const SESSION_STATUS_LABEL: Record<SessionStatus, string> = {
  'needs-input': 'Needs you',
  running: 'Running',
  unseen: 'New result',
  idle: ''
}

const POUR_MARKS = {
  ok: { label: 'Pitcher run', Icon: PitcherIcon },
  error: { label: 'Failed Pitcher run', Icon: ExclamationTriangleIcon },
  stopped: { label: 'Stopped Pitcher run', Icon: StopIcon }
}

function PourMark({ status }: { status: keyof typeof POUR_MARKS }): JSX.Element {
  const { label, Icon } = POUR_MARKS[status]
  return (
    <span className={`pour-mark ${status}`} role="img" aria-label={label} title={label}>
      <Icon />
    </span>
  )
}

function History({
  searchRef,
  sessions,
  error,
  activeId,
  statusOf,
  onOpen,
  onDelete,
  onClear,
  onClose
}: {
  searchRef: React.RefObject<HTMLInputElement | null>
  sessions: SessionSummary[]
  error: string | null
  activeId: string
  statusOf: (id: string) => SessionStatus
  onOpen: (id: string) => void
  onDelete: (id: string) => void
  onClear: () => void
  onClose: () => void
}): JSX.Element {
  const [query, setQuery] = useState('')
  // Set once the user clicks "Clear all", so the button turns into a confirm.
  const [confirmClear, setConfirmClear] = useState(false)

  const q = query.trim().toLowerCase()
  const filtered = q
    ? sessions.filter((s) => (s.title || '').toLowerCase().includes(q))
    : sessions

  return (
    <div className="pantry-overlay history-overlay" onClick={onClose}>
      <aside className="pantry history-panel" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <div>
            <h2>
              <ClockIcon /> History
            </h2>
            <p className="pantry-sub">Reopen a past conversation to pick up where you left off</p>
          </div>
          <button className="pantry-close" onClick={onClose} aria-label="Close" title="Close">
            <XMarkIcon />
          </button>
        </header>
        <div className="history-search">
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search conversations…"
            aria-label="Search conversations"
            autoFocus
          />
          {sessions.length > 0 &&
            (confirmClear ? (
              <div className="history-confirm">
                <span>Delete all?</span>
                <button
                  className="history-confirm-yes"
                  onClick={() => {
                    onClear()
                    setConfirmClear(false)
                  }}
                >
                  Yes, clear all
                </button>
                <button className="history-confirm-no" onClick={() => setConfirmClear(false)}>
                  Cancel
                </button>
              </div>
            ) : (
              <button
                className="history-clear"
                onClick={() => setConfirmClear(true)}
                title="Delete every saved conversation"
              >
                <TrashIcon /> Clear all
              </button>
            ))}
        </div>
        <div className="history-list">
          {error && <div className="line error" role="alert">{error}</div>}
          {sessions.length === 0 && (
            <div className="empty">No saved conversations yet. They'll appear here once you chat.</div>
          )}
          {sessions.length > 0 && filtered.length === 0 && (
            <div className="empty">No conversations match "{query}".</div>
          )}
          {filtered.map((s) => {
            const status = statusOf(s.id)
            const unreadable = s.storageStatus === 'unreadable'
            return (
              <div
                key={s.id}
                className={`history-item ${s.id === activeId ? 'active' : ''}`}
              >
                <button
                  className="history-open"
                  onClick={() => onOpen(s.id)}
                  disabled={unreadable}
                  title={unreadable ? `Could not read ${s.id}.json or its backup` : 'Open this conversation'}
                >
                  <span className="history-title">
                    {s.pourStatus && <PourMark status={s.pourStatus} />}
                    {s.title || 'Untitled conversation'}
                  </span>
                  <span className="history-meta">
                    {unreadable ? `${s.id}.json` : (
                      <>
                        {s.storageStatus === 'recovered' && (
                          <span className="history-status">Backup copy</span>
                        )}
                        {status !== 'idle' && (
                          <span className={`history-status ${status}`}>{SESSION_STATUS_LABEL[status]}</span>
                        )}
                        {new Date(s.updatedAt).toLocaleString()} · {s.messageCount} message
                        {s.messageCount === 1 ? '' : 's'}
                        {s.id === activeId ? ' · current' : ''}
                      </>
                    )}
                  </span>
                </button>
                <button
                  className="history-del"
                  onClick={() => onDelete(s.id)}
                  aria-label="Delete conversation"
                  title={
                    status === 'idle' ? 'Delete conversation' : 'Stop and delete this conversation'
                  }
                >
                  <TrashIcon />
                </button>
              </div>
            )
          })}
        </div>
      </aside>
    </div>
  )
}

// The Recipes slide-over: saved, reusable procedures (SKILL.md-style markdown)
// the agent can follow to resolve repeatable tasks faster. Only each recipe's
// description reaches the model up front; it loads the full body on demand.
function Recipes({
  recipes,
  onChanged,
  onClose
}: {
  recipes: Recipe[]
  onChanged: (list: Recipe[]) => void
  onClose: () => void
}): JSX.Element {
  const [editing, setEditing] = useState<Recipe | null>(null)
  const [query, setQuery] = useState('')
  const [message, setMessage] = useState<string | null>(null)

  const blank = (): Recipe => ({ id: '', name: '', description: '', body: '', enabled: true })

  const shown = recipes.filter((r) =>
    `${r.name} ${r.description}`.toLowerCase().includes(query.trim().toLowerCase())
  )

  const run = async (action: () => Promise<void>): Promise<void> => {
    try {
      await action()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err))
    }
  }

  const save = (r: Recipe): Promise<void> =>
    run(async () => {
      onChanged(await window.api.saveRecipe({ ...r, id: r.id || undefined }))
      setEditing(null)
      setMessage(null)
    })
  const remove = (r: Recipe): Promise<void> =>
    run(async () => {
      if (!window.confirm(`Delete the recipe "${r.name}"?`)) return
      onChanged(await window.api.deleteRecipe(r.id))
    })
  const toggle = (r: Recipe): Promise<void> =>
    run(async () => onChanged(await window.api.setRecipeEnabled(r.id, !r.enabled)))
  const exportOne = (r: Recipe): Promise<void> =>
    run(async () => {
      if (await window.api.exportRecipe(r.id)) setMessage(`Exported "${r.name}".`)
    })
  const importFiles = (): Promise<void> =>
    run(async () => {
      const result = await window.api.importRecipes()
      if (!result) return
      onChanged(result.recipes)
      const parts = [`Imported ${result.imported} recipe${result.imported === 1 ? '' : 's'}.`]
      if (result.errors.length > 0) parts.push(result.errors.join(' '))
      setMessage(parts.join(' '))
    })

  return (
    <div className="pantry-overlay history-overlay" onClick={onClose}>
      <aside className="pantry history-panel" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <div>
            <h2>
              <BookOpenIcon /> Recipes
            </h2>
            <p className="pantry-sub">
              Saved procedures the agent follows for repeatable tasks. Write one, paste one, or
              import a SKILL.md file.
            </p>
          </div>
          <button className="pantry-close" onClick={onClose} aria-label="Close" title="Close">
            <XMarkIcon />
          </button>
        </header>

        {editing ? (
          <RecipeEditor
            key={editing.id || 'new'}
            initial={editing}
            error={message}
            onCancel={() => {
              setEditing(null)
              setMessage(null)
            }}
            onSave={save}
          />
        ) : (
          <>
            <div className="history-search recipe-toolbar">
              <button
                className="pantry-add"
                onClick={() => {
                  setMessage(null)
                  setEditing(blank())
                }}
              >
                <PlusIcon /> New recipe
              </button>
              <button className="history-confirm-no" onClick={() => void importFiles()}>
                Import…
              </button>
              <input
                type="text"
                placeholder="Search recipes…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            {message && <div className="recipe-message">{message}</div>}
            <div className="history-list">
              {recipes.length === 0 && (
                <div className="empty">
                  No recipes yet. A recipe is a short markdown guide, like &quot;how to triage a
                  bug report&quot;, that the agent loads when a task matches its description.
                </div>
              )}
              {recipes.length > 0 && shown.length === 0 && (
                <div className="empty">No recipes match your search.</div>
              )}
              {shown.map((r) => (
                <div key={r.id} className={`history-item ${r.enabled ? '' : 'disabled'}`}>
                  <button
                    className="history-open"
                    onClick={() => {
                      setMessage(null)
                      setEditing(r)
                    }}
                    title="Edit this recipe"
                  >
                    <span className="history-title" aria-label={`${r.name}${r.enabled ? '' : ' (paused)'}`}>
                      {r.enabled ? <BookOpenIcon /> : <PauseIcon />} {r.name}
                    </span>
                    <span className="history-meta">
                      {r.description || 'No description, so the agent can’t tell when to use it'}
                      {' · ~'}
                      {estimateRecipeTokens(r.body)} tokens
                    </span>
                  </button>
                  <button
                    className="history-del"
                    onClick={() => void exportOne(r)}
                    aria-label="Export recipe"
                    title="Export as a SKILL.md file"
                  >
                    <ArrowDownTrayIcon />
                  </button>
                  <button
                    className="history-del"
                    onClick={() => void toggle(r)}
                    aria-label={r.enabled ? 'Disable' : 'Enable'}
                    title={r.enabled ? 'Disable' : 'Enable'}
                  >
                    {r.enabled ? <PauseIcon /> : <PlayIcon />}
                  </button>
                  <button
                    className="history-del"
                    onClick={() => void remove(r)}
                    aria-label="Delete recipe"
                    title="Delete recipe"
                  >
                    <TrashIcon />
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </aside>
    </div>
  )
}

// The create/edit form for one recipe. A SKILL.md can also be pasted in whole
// and split into its fields, for recipes written elsewhere.
function RecipeEditor({
  initial,
  error,
  onCancel,
  onSave
}: {
  initial: Recipe
  error: string | null
  onCancel: () => void
  onSave: (r: Recipe) => void
}): JSX.Element {
  const [draft, setDraft] = useState<Recipe>(initial)
  const [pasted, setPasted] = useState('')
  const set = (patch: Partial<Recipe>): void => setDraft((d) => ({ ...d, ...patch }))

  const tooLong = draft.body.length > MAX_RECIPE_CHARS
  const heavy = draft.body.length > LARGE_RECIPE_CHARS
  const canSave = draft.name.trim().length > 0 && draft.body.trim().length > 0 && !tooLong

  function fillFromPaste(): void {
    const parsed = parseRecipeMarkdown(pasted, draft.name)
    setDraft((d) => ({ ...d, ...parsed }))
    setPasted('')
  }

  return (
    <div className="pitcher-editor">
      <label className="pitcher-field">
        <span>Name</span>
        <input
          type="text"
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder="Triage a bug report"
        />
      </label>

      <label className="pitcher-field">
        <span>
          Description{' '}
          <em className="pitcher-hint">
            (shown in the recipe picker, so say what it does and when it applies)
          </em>
        </span>
        <input
          type="text"
          value={draft.description}
          onChange={(e) => set({ description: e.target.value })}
          placeholder="Use when the user shares a bug report and wants it triaged."
        />
      </label>

      <label className="pitcher-field">
        <span>Instructions (markdown)</span>
        <textarea
          rows={12}
          value={draft.body}
          onChange={(e) => set({ body: e.target.value })}
          placeholder={'1. Read the report and note the steps to reproduce.\n2. …'}
        />
        <em className={`pitcher-hint${tooLong ? ' recipe-error' : ''}`}>
          ~{estimateRecipeTokens(draft.body)} tokens
          {tooLong
            ? ` , too long (limit ${MAX_RECIPE_CHARS} characters).`
            : heavy
              ? ' , heavy: it uses a lot of context each time it is loaded. Consider trimming it.'
              : ''}
        </em>
      </label>

      <details className="recipe-paste">
        <summary>Paste a SKILL.md</summary>
        <textarea
          rows={6}
          value={pasted}
          onChange={(e) => setPasted(e.target.value)}
          placeholder={'---\nname: My recipe\ndescription: When to use it\n---\n\nSteps…'}
        />
        <button className="history-confirm-no" disabled={!pasted.trim()} onClick={fillFromPaste}>
          Fill the fields above
        </button>
      </details>

      {error && <div className="recipe-message recipe-error">{error}</div>}

      <div className="pitcher-actions">
        <button className="history-confirm-no" onClick={onCancel}>
          Cancel
        </button>
        <button
          className="pantry-add"
          disabled={!canSave}
          onClick={() =>
            onSave({
              ...draft,
              name: draft.name.trim(),
              description: draft.description.trim(),
              body: draft.body.trim()
            })
          }
        >
          Save recipe
        </button>
      </div>
    </div>
  )
}

// The Pitchers slide-over: manage scheduled tasks ("Pitchers") that pour fresh
// results on a timer or when the app opens. Each Pitcher is a saved prompt plus
// a trigger, an output target, and a whitelist of tools it may auto-run.
function Pitchers({
  pitchers,
  tools,
  recipes,
  runningIds,
  onChanged,
  onOpenSession,
  onClose
}: {
  pitchers: Pitcher[]
  tools: AgentTool[]
  recipes: Recipe[]
  runningIds: string[]
  onChanged: (list: Pitcher[]) => void
  onOpenSession: (id: string) => void
  onClose: () => void
}): JSX.Element {
  const [editing, setEditing] = useState<Pitcher | null>(null)
  const [pouringId, setPouringId] = useState<string | null>(null)

  const blank = (): Pitcher => ({
    id: crypto.randomUUID(),
    name: 'Morning brief',
    enabled: true,
    prompt: 'Fetch a website and summarize the key points in a few bullets.',
    trigger: { type: 'daily', at: '08:00' },
    output: 'chat',
    allowedTools: []
  })

  const save = async (p: Pitcher): Promise<void> => {
    onChanged(await window.api.savePitcher(p))
    setEditing(null)
  }
  const remove = async (id: string): Promise<void> => {
    onChanged(await window.api.deletePitcher(id))
  }
  const toggle = async (p: Pitcher): Promise<void> => {
    onChanged(await window.api.savePitcher({ ...p, enabled: !p.enabled }))
  }
  const pour = async (id: string): Promise<void> => {
    setPouringId(id)
    try {
      const r = await window.api.runPitcher(id)
      onChanged(await window.api.listPitchers())
      if (r.ok && r.sessionId) onOpenSession(r.sessionId)
    } finally {
      setPouringId(null)
    }
  }

  const describeTrigger = (p: Pitcher): string => describeTriggerLabel(p.trigger)

  return (
    <div className="pantry-overlay history-overlay" onClick={onClose}>
      <aside className="pantry history-panel" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <div>
            <h2>
              <PitcherIcon /> Pitchers
            </h2>
            <p className="pantry-sub">
              Scheduled tasks, poured fresh on a timer or when the app opens
            </p>
          </div>
          <button className="pantry-close" onClick={onClose} aria-label="Close" title="Close">
            <XMarkIcon />
          </button>
        </header>

        {editing ? (
          <PitcherEditor
            key={editing.id}
            initial={editing}
            tools={tools}
            recipes={recipes}
            onCancel={() => setEditing(null)}
            onSave={save}
          />
        ) : (
          <>
            <div className="history-search">
              <button className="pantry-add" onClick={() => setEditing(blank())}>
                <PlusIcon /> New Pitcher
              </button>
            </div>
            <div className="history-list">
              {pitchers.length === 0 && (
                <div className="empty">
                  No Pitchers yet. Create one to have the agent pour a fresh result on a
                  schedule.
                </div>
              )}
              {pitchers.map((p) => (
                <div key={p.id} className={`history-item ${p.enabled ? '' : 'disabled'}`}>
                  <button
                    className="history-open"
                    onClick={() => setEditing(p)}
                    title="Edit this Pitcher"
                  >
                    <span className="history-title" aria-label={`${p.name}${p.enabled ? '' : ' (paused)'}`}>
                      {p.enabled ? <PitcherIcon /> : <PauseIcon />} {p.name}
                    </span>
                    <span className="history-meta">
                      {describeTrigger(p)} · serves {p.output}
                      {p.lastStatus === 'error' && (
                        <span className="pitcher-failed">
                          {' · failed'}
                          {p.lastError
                            ? `: ${p.lastError.length > 80 ? `${p.lastError.slice(0, 80)}…` : p.lastError}`
                            : ''}
                        </span>
                      )}
                      {p.lastStatus === 'stopped' && ' · stopped'}
                      {p.lastStatus === 'ok' && p.lastRunAt
                        ? ` · last ${new Date(p.lastRunAt).toLocaleString()}`
                        : ''}
                    </span>
                  </button>
                  {p.lastSessionId && (
                    <button
                      className="history-del"
                      onClick={() => onOpenSession(p.lastSessionId!)}
                      aria-label="Open last run"
                      title={
                        p.lastStatus === 'error'
                          ? "Open the failed run's conversation to see what happened"
                          : "Open the last run's conversation"
                      }
                    >
                      {p.lastStatus === 'error' ? <ExclamationTriangleIcon /> : <DocumentTextIcon />}
                    </button>
                  )}
                  {(runningIds.includes(p.id) || pouringId === p.id) ? (
                    <button
                      className="history-del pitcher-stop"
                      onClick={() => window.api.cancelPitcher(p.id)}
                      aria-label="Stop this pour"
                      title="Stop this pour"
                    >
                      <span className="pitcher-stop-ring" aria-hidden="true">
                        <span className="pitcher-stop-sq" />
                      </span>
                    </button>
                  ) : (
                    <button
                      className="history-del"
                      onClick={() => pour(p.id)}
                      disabled={pouringId !== null}
                      aria-label="Pour now"
                      title="Pour now"
                    >
                      <PlayIcon />
                    </button>
                  )}
                  <button
                    className="history-del"
                    onClick={() => toggle(p)}
                    aria-label={p.enabled ? 'Disable' : 'Enable'}
                    title={p.enabled ? 'Disable' : 'Enable'}
                  >
                    {p.enabled ? <PauseIcon /> : <PlayIcon />}
                  </button>
                  <button
                    className="history-del"
                    onClick={() => remove(p.id)}
                    aria-label="Delete Pitcher"
                    title="Delete Pitcher"
                  >
                    <TrashIcon />
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </aside>
    </div>
  )
}

// The create/edit form for a single Pitcher. The tool whitelist is the security
// crux: only the tools checked here are auto-approved when the Pitcher pours
// unattended, so a scheduled task can never run a tool it wasn't granted.
type WeeklyTrigger = Extract<PitcherTrigger, { type: 'weekly' }>
type MonthlyTrigger = Extract<PitcherTrigger, { type: 'monthly' }>

// A fresh trigger of the chosen type, keeping the time of day when switching
// between the time-based ones.
function defaultTrigger(type: string, at = '08:00'): PitcherTrigger {
  switch (type) {
    case 'weekly':
      return { type: 'weekly', days: [1], at }
    case 'monthly':
      return { type: 'monthly', day: 1, at }
    case 'interval':
      return { type: 'interval', everyMinutes: 60 }
    case 'on-open':
      return { type: 'on-open' }
    default:
      return { type: 'daily', at }
  }
}

const INTERVAL_PRESETS = [15, 30, 60, 120, 180, 240, 360, 480, 720, 1440]
const intervalOptions = (current: number): number[] =>
  INTERVAL_PRESETS.includes(current)
    ? INTERVAL_PRESETS
    : [...INTERVAL_PRESETS, current].sort((a, b) => a - b)
function PitcherEditor({
  initial,
  tools,
  recipes,
  onCancel,
  onSave
}: {
  initial: Pitcher
  tools: AgentTool[]
  recipes: Recipe[]
  onCancel: () => void
  onSave: (p: Pitcher) => void
}): JSX.Element {
  const [draft, setDraft] = useState<Pitcher>(initial)
  const [toolSearch, setToolSearch] = useState<string>('')

  const set = (patch: Partial<Pitcher>): void => setDraft((d) => ({ ...d, ...patch }))

  const toggleRecipe = (id: string): void =>
    setDraft((d) => {
      const current = d.recipes ?? []
      return {
        ...d,
        recipes: current.includes(id) ? current.filter((r) => r !== id) : [...current, id]
      }
    })

  const toggleTool = (qualified: string): void =>
    setDraft((d) => ({
      ...d,
      allowedTools: d.allowedTools.includes(qualified)
        ? d.allowedTools.filter((t) => t !== qualified)
        : [...d.allowedTools, qualified]
    }))

  const canSave =
    draft.name.trim().length > 0 &&
    draft.prompt.trim().length > 0 &&
    !('at' in draft.trigger && !draft.trigger.at) &&
    !(draft.trigger.type === 'weekly' && draft.trigger.days.length === 0)

  const filteredTools = useMemo(() => {
    const query = toolSearch.toLowerCase()
    return tools.filter((t) =>
      `${t.serverId} ${t.toolName}`.toLowerCase().includes(query)
    )
  }, [tools, toolSearch])

  return (
    <div className="pitcher-editor">
      <label className="pitcher-field">
        <span>Name</span>
        <input
          type="text"
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder="Morning brief"
        />
      </label>

      <label className="pitcher-field">
        <span>Prompt</span>
        <textarea
          rows={4}
          value={draft.prompt}
          onChange={(e) => set({ prompt: e.target.value })}
          placeholder="Fetch https://example.com and summarize it in 5 bullets."
        />
      </label>

      <div className="pitcher-field">
        <span>Trigger</span>
        <div className="pitcher-row">
          <select
            value={draft.trigger.type}
            onChange={(e) =>
              set({
                trigger: defaultTrigger(
                  e.target.value,
                  'at' in draft.trigger ? draft.trigger.at : undefined
                )
              })
            }
          >
            <option value="daily">Daily at</option>
            <option value="weekly">Weekly on</option>
            <option value="monthly">Monthly on day</option>
            <option value="interval">Every</option>
            <option value="on-open">When the app opens</option>
          </select>
          {draft.trigger.type === 'monthly' && (
            <input
              type="number"
              min={1}
              max={31}
              className="pitcher-day-number"
              value={draft.trigger.day}
              onChange={(e) => {
                const day = Math.min(31, Math.max(1, parseInt(e.target.value, 10) || 1))
                set({ trigger: { ...(draft.trigger as MonthlyTrigger), day } })
              }}
            />
          )}
          {(draft.trigger.type === 'daily' ||
            draft.trigger.type === 'weekly' ||
            draft.trigger.type === 'monthly') && (
            <input
              type="time"
              value={draft.trigger.at}
              onChange={(e) => set({ trigger: { ...draft.trigger, at: e.target.value } as PitcherTrigger })}
            />
          )}
          {draft.trigger.type === 'interval' && (
            <select
              value={draft.trigger.everyMinutes}
              onChange={(e) =>
                set({ trigger: { type: 'interval', everyMinutes: parseInt(e.target.value, 10) } })
              }
            >
              {intervalOptions(draft.trigger.everyMinutes).map((m) => (
                <option key={m} value={m}>
                  {m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`}
                </option>
              ))}
            </select>
          )}
        </div>
        {draft.trigger.type === 'weekly' && (
          <div className="pitcher-days">
            {DAY_NAMES.map((name, day) => {
              const trigger = draft.trigger as WeeklyTrigger
              const on = trigger.days.includes(day)
              return (
                <button
                  key={name}
                  type="button"
                  className={`pitcher-day${on ? ' active' : ''}`}
                  aria-pressed={on}
                  title={name}
                  onClick={() => {
                    const days = on ? trigger.days.filter((d) => d !== day) : [...trigger.days, day]
                    set({ trigger: { ...trigger, days: days.sort((a, b) => a - b) } })
                  }}
                >
                  {name.slice(0, 3)}
                </button>
              )
            })}
          </div>
        )}
        {draft.trigger.type === 'interval' && (
          <em className="pitcher-hint">Runs while the app is open; missed runs aren&apos;t caught up.</em>
        )}
      </div>

      <label className="pitcher-field">
        <span>Serve to</span>
        <select
          value={draft.output}
          onChange={(e) => set({ output: e.target.value as Pitcher['output'] })}
        >
          <option value="napkin">Napkin (rich artifact)</option>
          <option value="chat">Chat (saved conversation)</option>
        </select>
      </label>

      <div className="pitcher-field">
        <span>
          Allowed tools{' '}
          <em className="pitcher-hint">
            (auto-approved during a pour, everything else is blocked)
          </em>
        </span>
        <input
          type="text"
          className="pitcher-search"
          placeholder="Search tools..."
          value={toolSearch}
          onChange={(e) => setToolSearch(e.target.value)}
        />
        <div className="pitcher-tools">
          {tools.length === 0 && (
            <div className="empty">
              No tools connected. Stock some in the Pantry so Pitchers can fetch, read, or
              write.
            </div>
          )}
          {filteredTools.length === 0 && tools.length > 0 && (
            <div className="empty">No tools match your search.</div>
          )}
          {filteredTools.map((t) => (
            <label key={t.qualifiedName} className="pitcher-tool">
              <input
                type="checkbox"
                checked={draft.allowedTools.includes(t.qualifiedName)}
                onChange={() => toggleTool(t.qualifiedName)}
              />
              <span className="pitcher-tool-name">
                {t.serverId} · {t.toolName}
              </span>
            </label>
          ))}
        </div>
        {tools.length > 0 && (
          <em className="pitcher-hint">
            Don&apos;t see a tool you need? Enable its server in the Pantry, then reopen this
            editor , only connected tools can be added.
          </em>
        )}
      </div>

      {recipes.length > 0 && (
        <div className="pitcher-field">
          <span>
            Recipes{' '}
            <em className="pitcher-hint">(their instructions are included every time this task runs)</em>
          </span>
          <div className="pitcher-tools">
            {recipes.map((r) => (
              <label key={r.id} className="pitcher-tool" title={r.description}>
                <input
                  type="checkbox"
                  checked={(draft.recipes ?? []).includes(r.id)}
                  onChange={() => toggleRecipe(r.id)}
                />
                <span className="pitcher-tool-name">
                  {r.name}
                  {r.enabled ? '' : ' (disabled)'}
                </span>
              </label>
            ))}
          </div>
        </div>
      )}

      <div className="pitcher-actions">
        <button className="history-confirm-no" onClick={onCancel}>
          Cancel
        </button>
        <button
          className="pantry-add"
          disabled={!canSave}
          onClick={() => onSave({ ...draft, name: draft.name.trim(), prompt: draft.prompt.trim() })}
        >
          Save Pitcher
        </button>
      </div>
    </div>
  )
}

// A compact footer popover listing the models the Lemonade server currently
// holds in memory (it can keep several resident at once). Lets the user switch
// the active chat model to another loaded one, or free an idle model's RAM,
// without opening the full Models panel. Opens upward from the status bar.
function LoadedModelsPopover({
  models,
  activeId,
  busyId,
  onUse,
  onUnload,
  onManage,
  onClose
}: {
  models: ModelInfo[]
  /** Id of the app's active chat model, so its row is flagged and pinned first. */
  activeId?: string
  /** Id of the model currently loading/unloading, or null. */
  busyId: string | null
  onUse: (id: string) => void
  onUnload: (id: string) => void
  onManage: () => void
  onClose: () => void
}): JSX.Element {
  // Active model first, then alphabetical, so what you're chatting with leads.
  const ordered = [...models].sort((a, b) => {
    const aActive = a.id === activeId
    const bActive = b.id === activeId
    if (aActive !== bActive) return aActive ? -1 : 1
    return a.id.localeCompare(b.id)
  })
  const busy = busyId != null
  return (
    <div className="loaded-pop" role="dialog" aria-label="Loaded models">
      <div className="loaded-pop-head">
        <span>In memory · {models.length}</span>
        <button className="loaded-pop-x" onClick={onClose} aria-label="Close" title="Close">
          <XMarkIcon />
        </button>
      </div>
      {ordered.map((m) => {
        const isActive = m.id === activeId
        const rowBusy = busyId === m.id
        const meta = [
          m.omni ? 'omni' : m.type,
          m.maxContextWindow ? `${(m.maxContextWindow / 1024).toFixed(0)}K ctx` : null,
          m.sizeGb ? `${m.sizeGb.toFixed(1)} GB` : null
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <div key={m.id} className={`loaded-row ${isActive ? 'active' : ''}`}>
            <span className="loaded-dot" />
            <div className="loaded-row-text">
              <div className="loaded-row-name" title={m.id}>
                {m.id}
              </div>
              {meta && <div className="loaded-row-meta">{meta}</div>}
            </div>
            {isActive ? (
              <div className="loaded-row-actions">
                <span className="loaded-row-badge">Active</span>
                <button
                  className="loaded-row-link"
                  disabled={busy}
                  onClick={() => onUnload(m.id)}
                  title="Free this model's memory, even mid-generation (reloads on the next request)"
                >
                  {rowBusy ? '…' : 'Unload'}
                </button>
              </div>
            ) : (
              <div className="loaded-row-actions">
                <button
                  className="loaded-row-link primary"
                  disabled={busy}
                  onClick={() => onUse(m.id)}
                  title="Make this the active chat model"
                >
                  {rowBusy ? '…' : 'Use'}
                </button>
                <button
                  className="loaded-row-link"
                  disabled={busy}
                  onClick={() => onUnload(m.id)}
                  title="Free this model's memory (stays on disk)"
                >
                  Unload
                </button>
              </div>
            )}
          </div>
        )
      })}
      <button className="loaded-pop-foot" onClick={onManage}>
        Manage all models →
      </button>
    </div>
  )
}

// The Models slide-over: lists the models the Lemonade server knows about and
// lets the user load one as the agent's chat model. Models whose labels
// advertise tool-calling are highlighted and sorted first, since those are the
// ones that work well in the agent loop.
function Models({
  onClose,
  onChanged,
  downloads,
  busyId,
  setBusyId,
  onDownload,
  onCancelDownload
}: {
  onClose: () => void
  onChanged: () => void
  /** Live download jobs keyed by model id, owned by the app shell. */
  downloads: Record<string, DownloadJob>
  /** Id of the model currently being loaded into memory, or null. */
  busyId: string | null
  setBusyId: (id: string | null) => void
  /** Start a server-owned download; rejects if the server refuses to start it. */
  onDownload: (id: string) => Promise<void>
  /** Cancel and remove a download job. */
  onCancelDownload: (job: DownloadJob) => Promise<void>
}): JSX.Element {
  const [models, setModels] = useState<ModelInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Quick-access filter across the catalogue.
  const [filter, setFilter] = useState<'all' | 'recommended' | 'agent'>('all')
  // Free-text search across model id, capability labels, and Omni components.
  const [search, setSearch] = useState('')
  const [tab, setTab] = useState<'all' | 'downloaded'>('all')
  // Remembers the last-seen download jobs so we can detect when one finishes
  // (transitions to complete, or disappears from the server list) and refresh
  // the model list so the just-downloaded model flips to a Load action.
  const prevDownloads = useRef<Record<string, DownloadJob>>({})

  function refresh(): void {
    setLoading(true)
    window.api
      .listModels()
      .then(setModels)
      .catch(() => setModels([]))
      .finally(() => setLoading(false))
  }

  useEffect(refresh, [])

  // When a tracked download completes (or is cleared from the server), refresh
  // the model list so its card reflects the new on-disk state.
  useEffect(() => {
    const prev = prevDownloads.current
    let finished = false
    for (const name of Object.keys(prev)) {
      const before = prev[name]
      const now = downloads[name]
      const wasActive = before.running || before.status === 'downloading'
      if (wasActive && (!now || now.complete || now.status === 'completed')) finished = true
    }
    prevDownloads.current = downloads
    if (finished) refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [downloads])

  async function load(id: string): Promise<void> {
    setBusyId(id)
    setError(null)
    try {
      setModels(await window.api.loadModel(id))
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      refresh()
    } finally {
      setBusyId(null)
    }
  }

  async function download(id: string): Promise<void> {
    setError(null)
    try {
      await onDownload(id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function cancelDownload(job: DownloadJob): Promise<void> {
    await onCancelDownload(job)
  }

  async function unload(id: string): Promise<void> {
    setBusyId(id)
    setError(null)
    try {
      setModels(await window.api.unloadModel(id))
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      refresh()
    } finally {
      setBusyId(null)
    }
  }

  async function remove(id: string): Promise<void> {
    setBusyId(id)
    setError(null)
    try {
      setModels(await window.api.deleteModel(id))
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      refresh()
    } finally {
      setBusyId(null)
    }
  }

  // The active filter: 'recommended' = Omni collections, 'agent' = tool-calling
  // capable. 'all' passes everything through.
  const matchesFilter = (m: ModelInfo): boolean =>
    filter === 'all' ? true : filter === 'recommended' ? m.omni : m.agentReady

  // Free-text match: case-insensitive substring across the model id, its
  // capability labels, and any Omni component names. An empty query matches all.
  const query = search.trim().toLowerCase()
  const matchesSearch = (m: ModelInfo): boolean => {
    if (!query) return true
    const haystack = [m.id, ...m.labels, ...(m.components ?? [])].join(' ').toLowerCase()
    return haystack.includes(query)
  }

  // Downloads in progress stay on top whatever the tab, filter or search says.
  const { downloading, rest } = splitDownloading(models, downloads)
  const inTab = tab === 'downloaded' ? rest.filter((m) => m.downloaded) : rest
  const filtered = inTab.filter((m) => matchesFilter(m) && matchesSearch(m))
  const { loaded, llms, others } = groupModels(filtered)
  const downloadedCount = models.filter((m) => m.downloaded).length
  const noneDownloaded =
    !loading && tab === 'downloaded' && models.length > 0 && downloadedCount === 0
  const nothingMatches = !loading && inTab.length > 0 && filtered.length === 0

  const renderModel = (m: ModelInfo): JSX.Element => (
    <ModelCard
      key={m.id}
      model={m}
      busy={busyId === m.id}
      download={downloads[m.id]}
      onLoad={() => void load(m.id)}
      onUnload={() => void unload(m.id)}
      onDownload={() => void download(m.id)}
      onCancelDownload={() => downloads[m.id] && void cancelDownload(downloads[m.id])}
      onDelete={() => void remove(m.id)}
    />
  )

  return (
    <div className="pantry-overlay" onClick={onClose}>
      <aside className="pantry" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <div>
            <h2><CpuChipIcon /> Models</h2>
            <p className="pantry-sub">
              Download or load a model to run the agent
            </p>
          </div>
          <button className="pantry-close" onClick={onClose} aria-label="Close" title="Close">
            <XMarkIcon />
          </button>
        </header>

        <div className="models-tabs" role="tablist" aria-label="Model list">
          <button
            className={`models-tab ${tab === 'all' ? 'on' : ''}`}
            role="tab"
            aria-selected={tab === 'all'}
            onClick={() => setTab('all')}
          >
            All models
          </button>
          <button
            className={`models-tab ${tab === 'downloaded' ? 'on' : ''}`}
            role="tab"
            aria-selected={tab === 'downloaded'}
            onClick={() => setTab('downloaded')}
          >
            Downloaded{!loading && ` (${downloadedCount})`}
          </button>
        </div>

        <div className="models-search">
          <input
            type="search"
            className="models-search-input"
            placeholder="Search models by name or capability…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search models"
          />
        </div>

        <div className="models-filters" role="group" aria-label="Filter models">
          <button
            className={`filter-chip ${filter === 'all' ? 'on' : ''}`}
            onClick={() => setFilter('all')}
            aria-pressed={filter === 'all'}
          >
            All
          </button>
          <button
            className={`filter-chip ${filter === 'recommended' ? 'on' : ''}`}
            onClick={() => setFilter('recommended')}
            aria-pressed={filter === 'recommended'}
            title="Omni collections — recommended for agentic use"
          >
            <StarIcon /> Recommended
          </button>
          <button
            className={`filter-chip ${filter === 'agent' ? 'on' : ''}`}
            onClick={() => setFilter('agent')}
            aria-pressed={filter === 'agent'}
            title="Tool-calling models that work well in the agent loop"
          >
            Great for agents
          </button>
        </div>

        <div className="pantry-list">
          {loading && <div className="pantry-empty">Loading models…</div>}
          {!loading && models.length === 0 && (
            <div className="pantry-empty">
              No models reported. Is the Lemonade server running?
            </div>
          )}
          {error && <div className="card-status err">{error}</div>}

          {downloading.length > 0 && (
            <>
              <div className="pantry-section">Downloading</div>
              {downloading.map(renderModel)}
            </>
          )}

          {noneDownloaded && <div className="pantry-empty">No models downloaded yet.</div>}
          {nothingMatches && (
            <div className="pantry-empty">
              No models match {query ? 'your search' : 'this filter'}.{' '}
              <button
                className="link-inline"
                onClick={() => {
                  setFilter('all')
                  setSearch('')
                }}
              >
                Show all
              </button>
            </div>
          )}

          {loaded.length > 0 && (
            <>
              <div className="pantry-section">Loaded models</div>
              {loaded.map(renderModel)}
            </>
          )}

          {/* Keeps these from reading as part of the Downloading section. */}
          {downloading.length > 0 && llms.length > 0 && (
            <div className="pantry-section">Chat models</div>
          )}
          {llms.map(renderModel)}

          {others.length > 0 && (
            <>
              <div className="pantry-section">Other models (not for chat/agent)</div>
              {others.map(renderModel)}
            </>
          )}
        </div>

        <footer className="pantry-foot">
          Agentic tasks need a tool-calling model. Loading swaps the server's active model.
        </footer>
      </aside>
    </div>
  )
}

function ModelCard({
  model,
  busy,
  download,
  onLoad,
  onUnload,
  onDownload,
  onCancelDownload,
  onDelete
}: {
  model: ModelInfo
  busy: boolean
  download?: DownloadJob
  onLoad: () => void
  onUnload: () => void
  onDownload: () => void
  onCancelDownload: () => void
  onDelete: () => void
}): JSX.Element {
  // Two-step confirm for the destructive uninstall, so a stray click can't
  // wipe a multi-GB download.
  const [confirmDelete, setConfirmDelete] = useState(false)
  const ctx = model.maxContextWindow
    ? `${(model.maxContextWindow / 1024).toFixed(0)}K ctx`
    : null
  const size = model.sizeGb ? `${model.sizeGb.toFixed(2)} GB` : null
  const downloading = isDownloadInFlight(download)
  const failed = download?.status === 'error'
  return (
    <div className={`pantry-card ${model.active ? 'is-on' : ''}`}>
      <div className="card-main">
        <div className="card-title">
          <span className="card-name">{model.id}</span>
          {model.omni && <span className="badge rec"><StarIcon /> Omni · recommended</span>}
          {!model.omni && model.agentReady && (
            <span className="badge rec"><StarIcon /> Great for agents</span>
          )}
          {model.active && <span className="badge">Active</span>}
          {model.loaded && model.type !== 'llm' && (
            <span className="badge">{model.type} · not for chat</span>
          )}
          {/* Surface the download size up front for models not yet on disk, so
              the user knows how much they're about to pull before clicking. */}
          {!model.downloaded && !downloading && size && (
            <span className="badge size" title="Download size">
              <ArrowDownTrayIcon /> {size}
            </span>
          )}
        </div>
        <p className="card-blurb">
          {model.omni
            ? describeOmni(model)
            : model.labels.length > 0
              ? model.labels.join(' · ')
              : 'No capability labels reported.'}
        </p>
        <div className="card-status">
          {[
            ctx,
            size,
            model.downloaded ? 'downloaded' : 'not downloaded',
            model.loaded ? '● loaded on server' : null
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
        {downloading && (
          <div className="dl-progress" role="status" aria-live="polite">
            <div className="dl-bar">
              <div
                className={`dl-fill ${download!.status === 'paused' ? 'paused' : ''}`}
                style={{ width: `${Math.max(2, Math.round(download!.percent))}%` }}
              />
            </div>
            <div className="dl-meta">
              <span>
                {download!.status === 'paused' ? 'Paused' : 'Downloading'} ·{' '}
                {Math.round(download!.percent)}%
              </span>
              <span>
                {formatBytes(download!.bytesDownloaded)}
                {download!.bytesTotal > 0 ? ` / ${formatBytes(download!.bytesTotal)}` : ''}
                {download!.totalFiles && download!.totalFiles > 1
                  ? ` · file ${download!.fileIndex ?? 1}/${download!.totalFiles}`
                  : ''}
              </span>
            </div>
          </div>
        )}
        {failed && (
          <div className="card-status err">
            Download failed{download?.error ? `: ${download.error}` : ''}
          </div>
        )}
        {busy && (
          <div className="dl-progress" role="status" aria-live="polite">
            <div className="dl-bar indeterminate">
              <div className="dl-fill" />
            </div>
            <div className="dl-meta">
              <span>Loading model into memory…</span>
              <span>This can take a moment</span>
            </div>
          </div>
        )}
        {!model.agentReady && model.type === 'llm' && (
          <div className="card-status warn-note">
            No tool-calling label , may not reliably call tools in the agent loop.
          </div>
        )}
      </div>
      <div className="card-actions">
        {downloading ? (
          <button className="btn-off" onClick={onCancelDownload}>
            Cancel
          </button>
        ) : !model.downloaded ? (
          <button className="btn-on" disabled={busy} onClick={onDownload}>
            <ArrowDownTrayIcon /> Download
          </button>
        ) : (
          <button
            className={model.active ? 'btn-off' : 'btn-on'}
            disabled={busy || model.active}
            onClick={onLoad}
            title={
              model.active
                ? 'This is the active chat model'
                : model.loaded
                  ? 'Already loaded in server memory — switch to it instantly'
                  : 'Load this model into server memory (takes a moment)'
            }
          >
            {busy ? 'Loading…' : model.active ? 'Active' : model.loaded ? 'Use' : 'Load'}
          </button>
        )}
        {model.loaded && !downloading && (
          <button
            className="btn-off"
            disabled={busy}
            onClick={onUnload}
            title={
              model.active
                ? 'Free this model from server memory, even mid-generation (reloads on the next request)'
                : "Free this model's memory (stays on disk)"
            }
          >
            Unload
          </button>
        )}
        {/* Uninstall is offered only for models actually on disk. A two-step
            confirm guards the destructive delete. */}
        {model.downloaded && !downloading && !confirmDelete && (
          <button
            className="btn-remove"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
            title="Delete this model from disk to free up space"
          >
            <TrashIcon /> Uninstall
          </button>
        )}
        {model.downloaded && !downloading && confirmDelete && (
          <>
            <button
              className="btn-danger"
              disabled={busy}
              onClick={() => {
                setConfirmDelete(false)
                onDelete()
              }}
              title="Permanently delete this model's files"
            >
              {busy ? 'Deleting…' : 'Confirm delete'}
            </button>
            <button className="btn-off" disabled={busy} onClick={() => setConfirmDelete(false)}>
              Keep
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function shortModelName(name: string): string {
  return name.length > 12 ? `${name.slice(0, 12)}…` : name
}

// Human-readable byte size for download progress (e.g. "1.34 GB", "512 MB").
function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / Math.pow(1024, i)
  return `${value.toFixed(i >= 3 ? 2 : i >= 2 ? 1 : 0)} ${units[i]}`
}

// The sticky plan bar shown above the composer while the agent has an active
// plan. Collapsed, it summarizes the current step and overall progress (e.g.
// "Creating README.md… (2/4)"); expanded, it reveals the full checklist. Driven
// by the update_plan tool's plan_updated events.
// A sticky bar shown above the composer while one or more Pitchers pour in the
// background. A lone pour shows an inline row with its own Stop button. Two or
// more collapse into a single stacked chip with a count badge , so a burst of
// concurrent pours never grows the bar tall enough to crowd the composer , that
// the user taps to manage (and stop) them all in the Pitchers panel.
function PourBar({
  pitchers,
  runningIds,
  onStop,
  onManage
}: {
  pitchers: Pitcher[]
  runningIds: string[]
  onStop: (id: string) => void
  onManage: () => void
}): JSX.Element {
  const nameFor = (id: string): string => pitchers.find((p) => p.id === id)?.name ?? 'Pitcher'

  if (runningIds.length > 1) {
    return (
      <div className="pour-bar">
        <span className="pour-bar-track" aria-hidden="true" />
        <button
          className="pour-bar-stacked"
          onClick={onManage}
          title="Manage the running pours in the Pitchers panel"
        >
          <span className="pour-bar-emoji" aria-hidden="true">
            <PitcherIcon />
          </span>
          <span className="pour-bar-label">
            <b>{runningIds.length} Pitchers pouring…</b>
            <span className="pour-bar-sub">{runningIds.map(nameFor).join(', ')}</span>
          </span>
          <span className="pour-bar-manage">Manage →</span>
        </button>
      </div>
    )
  }

  const id = runningIds[0]
  return (
    <div className="pour-bar">
      <span className="pour-bar-track" aria-hidden="true" />
      <div className="pour-bar-row">
        <span className="pour-bar-emoji" aria-hidden="true">
          <PitcherIcon />
        </span>
        <span className="pour-bar-label">
          Pouring <b>“{nameFor(id)}”</b>
          <span className="pour-bar-sub">Running in the background</span>
        </span>
        <button
          className="pour-bar-stop"
          onClick={() => onStop(id)}
          title="Stop this pour"
          aria-label={`Stop pouring ${nameFor(id)}`}
        >
          <span className="pour-bar-stop-sq" aria-hidden="true" />
          Stop
        </button>
      </div>
    </div>
  )
}

function PlanSteps({ steps, className = '' }: { steps: PlanStep[]; className?: string }): JSX.Element {
  return (
    <ul className={`plan-list ${className}`}>
      {steps.map((step, i) => (
        <li key={i} className={`plan-step ${step.status}`}>
          <span className="plan-mark" aria-hidden="true" />
          <span className="plan-step-text">{step.title}</span>
        </li>
      ))}
    </ul>
  )
}

function PlanBar({
  plan,
  needsApproval,
  showActions,
  blocked,
  onRun,
  onContinue,
  onDiscard,
  expanded,
  onToggle
}: {
  plan: SavedPlan
  needsApproval: boolean
  showActions: boolean
  blocked: boolean
  onRun: (mode: RunMode) => void
  onContinue: () => void
  onDiscard: () => void
  expanded: boolean
  onToggle: () => void
}): JSX.Element {
  const { steps } = plan
  const total = steps.length
  const done = steps.filter((s) => s.status === 'completed').length
  const allDone = done === total

  // The step to summarize when collapsed: the one in progress, else the first
  // not-yet-done step, else the last (everything complete).
  const activeIdx = (() => {
    const ip = steps.findIndex((s) => s.status === 'in-progress')
    if (ip !== -1) return ip
    const pending = steps.findIndex((s) => s.status !== 'completed')
    return pending !== -1 ? pending : total - 1
  })()
  const active = steps[activeIdx]
  const working = active?.status === 'in-progress' && plan.status === 'running'

  const summary = allDone
    ? 'Plan complete'
    : `${active?.title ?? 'Working'}${working ? '…' : ''}`
  const tag = plan.status === 'draft' ? 'Proposed' : plan.status === 'paused' ? 'Paused' : ''
  // Position shown as (current/total): the active step's place in the list, or
  // total/total once everything is finished.
  const position = allDone ? total : activeIdx + 1
  const fillPct = total > 0 ? Math.round((done / total) * 100) : 0
  const blockedHint = blocked ? 'Send or clear your message first' : undefined

  return (
    <div className={`plan-bar ${expanded ? 'open' : ''} ${allDone ? 'complete' : ''}`}>
      <button
        className="plan-bar-head"
        onClick={onToggle}
        aria-expanded={expanded}
        title={expanded ? 'Collapse plan' : 'Expand plan'}
      >
        <span className="plan-bar-caret" aria-hidden="true">
          <ChevronRightIcon />
        </span>
        {tag && <span className="plan-bar-tag">{tag}</span>}
        <span className="plan-bar-summary">{summary}</span>
        <span className="plan-bar-count">
          ({position}/{total})
        </span>
        <span className="plan-bar-progress" aria-hidden="true">
          <span className="plan-bar-fill" style={{ width: `${fillPct}%` }} />
        </span>
      </button>
      {expanded && (
        <div className="plan-bar-body">
          {plan.summary && <p className="plan-bar-about">{plan.summary}</p>}
          <PlanSteps steps={steps} className="plan-bar-list" />
        </div>
      )}
      {showActions && (
        <div className="plan-bar-actions">
          {needsApproval ? (
            <>
              <button className="continue-chip" onClick={() => onRun('check-in')} disabled={blocked} title={blockedHint}>
                <CompassIcon /> Run with Check in
              </button>
              <button className="continue-chip" onClick={() => onRun('hands-free')} disabled={blocked} title={blockedHint}>
                <BoltIcon /> Run Hands-free
              </button>
            </>
          ) : (
            <button className="continue-chip" onClick={onContinue} disabled={blocked} title={blockedHint}>
              Continue plan
            </button>
          )}
          <button className="continue-chip" onClick={onDiscard}>
            <TrashIcon /> Discard
          </button>
        </div>
      )}
    </div>
  )
}

// Condense a chain-of-thought into a one-line gist for the collapsed reasoning
// panel, in the style of "Reasoned about the Omni router's handling…". We take
// the first sentence, strip a leading first-person lead-in ("I'm looking at…",
// "Let me…") so it reads as a recap, cap the length, and trail off with an
// ellipsis so it reads naturally.
function reasoningSummary(text: string): string {
  const firstLine = text.trim().split(/\n+/)[0] ?? ''
  const firstSentence = (firstLine.split(/(?<=[.!?])\s/)[0] ?? firstLine).trim()
  let gist = firstSentence
    .replace(
      /^(i'?m|i am|i've|i have|i'?ll|i will|i need to|i should|i want to|let me|let's|first,?|now,?|okay,?|ok,?|so,?|looking at|checking|considering)\s+/i,
      ''
    )
    .trim()
  if (!gist) gist = firstSentence
  const max = 72
  if (gist.length > max) gist = gist.slice(0, max)
  // Drop any trailing punctuation/ellipsis before we add our own.
  gist = gist.replace(/[\s.,;:…]+$/, '')
  if (!gist) return 'Reasoned it through…'
  return `Reasoned ${gist.charAt(0).toLowerCase()}${gist.slice(1)}…`
}

// The model's chain-of-thought. While it streams it stays expanded so you can
// watch it think; once the turn moves on it collapses to a one-line gist (click
// to re-expand). The body is capped to a few lines and auto-scrolls so a long
// thought never balloons the transcript.
function ReasoningLine({
  entry
}: {
  entry: Extract<Entry, { kind: 'reasoning' }>
}): JSX.Element {
  const streaming = entry.streaming ?? false
  const [open, setOpen] = useState(streaming)
  const bodyRef = useRef<HTMLDivElement>(null)
  // Stick to the bottom as the thought streams , but back off the moment the
  // user scrolls up to read, and re-engage once they scroll back down.
  const stickRef = useRef(true)

  // Collapse automatically the moment streaming finishes; expand when a fresh
  // thought starts streaming.
  useEffect(() => {
    setOpen(streaming)
  }, [streaming])

  // Follow the latest lines as text streams in, unless the user has scrolled up.
  useEffect(() => {
    const body = bodyRef.current
    if (open && body && stickRef.current) body.scrollTop = body.scrollHeight
  }, [entry.text, open])

  function onBodyScroll(e: UIEvent<HTMLDivElement>): void {
    const el = e.currentTarget
    // Within a few px of the bottom counts as "following".
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8
  }

  return (
    <details
      className={`line reasoning ${streaming ? 'streaming' : ''}`}
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="reasoning-summary">
        <LightBulbIcon className="reasoning-icon" />
        <span className="reasoning-gist">
          {streaming ? 'Thinking…' : reasoningSummary(entry.text)}
        </span>
      </summary>
      <div className="reasoning-body" ref={bodyRef} onScroll={onBodyScroll}>
        {entry.text}
      </div>
    </details>
  )
}

function ToolLine({ entry }: { entry: Extract<Entry, { kind: 'tool' }> }): JSX.Element {
  const [undoing, setUndoing] = useState(false)
  const [undoStatus, setUndoStatus] = useState('')

  const undo = async (): Promise<void> => {
    if (!entry.undoToken || undoing) return
    setUndoing(true)
    setUndoStatus('')
    try {
      await window.api.undoFileChange(entry.undoToken)
      setUndoStatus('Undone')
    } catch (error) {
      setUndoStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setUndoing(false)
    }
  }

  return (
    <div className={`line tool ${entry.ok === false ? 'tool-err' : ''}`}>
      <span className="tool-label">{entry.label}</span>
      <span className="tool-detail">{entry.detail}</span>
      {entry.fileDiff && (
        <details className="tool-file-diff">
          <summary>View file diff</summary>
          <pre className="file-diff">{entry.fileDiff}</pre>
        </details>
      )}
      {entry.undoToken && (
        <div className="tool-undo">
          <button type="button" disabled={undoing || undoStatus === 'Undone'} onClick={() => void undo()}>
            {undoing ? 'Undoing…' : undoStatus === 'Undone' ? 'Undone' : 'Undo'}
          </button>
          {undoStatus && undoStatus !== 'Undone' && <span role="alert">{undoStatus}</span>}
        </div>
      )}
    </div>
  )
}

function ReplyContent({ entry }: { entry: Extract<Entry, { kind: 'assistant' }> }): JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState('')
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(entry.text, { async: false })), [entry.text])
  const [blocks, setBlocks] = useState<string[]>([])
  useEffect(() => {
    if (!entry.streaming) {
      setBlocks(Array.from(contentRef.current?.querySelectorAll('pre code') ?? [], (code) => code.textContent ?? ''))
    }
  }, [entry.streaming, html])
  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('Copied')
    } catch (error) {
      setStatus(`Copy failed: ${String(error)}`)
    }
  }
  const stats = entry.stats
  return (
    <>
      <div ref={contentRef} dangerouslySetInnerHTML={{ __html: html }} />
      {!entry.streaming && (
        <div className="reply-footer">
          <button className="continue-chip" onClick={() => void copy(entry.text)}>Copy reply</button>
          {blocks.map((text, i) => (
            <button key={i} className="continue-chip" onClick={() => void copy(text)}>
              {blocks.length === 1 ? 'Copy code' : `Copy code ${i + 1}`}
            </button>
          ))}
          {stats && <span>{(stats.durationMs / 1000).toFixed(1)}s · {stats.steps} steps · {stats.toolCalls} tool calls · {stats.modelRetries} retries</span>}
          {status && <span role="status">{status}</span>}
        </div>
      )}
    </>
  )
}

function Line({
  entry,
  onOpenNapkin
}: {
  entry: Entry
  onOpenNapkin?: (napkin: Napkin) => void
}): JSX.Element {
  if (entry.kind === 'tool') {
    return <ToolLine entry={entry} />
  }
  if (entry.kind === 'napkin') {
    const napkin = entry.napkin
    return (
      <div className="line napkin-chip-line">
        <button
          className="napkin-chip"
          onClick={() => onOpenNapkin?.(napkin)}
          title="Reopen on the napkin"
        >
          <span className="napkin-chip-icon" aria-hidden="true">
            <DocumentTextIcon />
          </span>
          <span className="napkin-chip-title">{napkin.title}</span>
          <span className="napkin-chip-kind">{napkin.kind}</span>
        </button>
      </div>
    )
  }
  if (entry.kind === 'plan') {
    const done = entry.steps.filter((s) => s.status === 'completed').length
    return (
      <div className="line plan">
        <div className="plan-head">
          <span className="plan-title">Plan</span>
          <span className="plan-count">
            {done}/{entry.steps.length}
          </span>
        </div>
        <ul className="plan-list">
          {entry.steps.map((step, i) => (
            <li key={i} className={`plan-step ${step.status}`}>
              <span className="plan-mark" aria-hidden="true" />
              <span className="plan-step-text">{step.title}</span>
            </li>
          ))}
        </ul>
      </div>
    )
  }
  if (entry.kind === 'error') {
    return <div className="line error">{entry.text}</div>
  }
  if (entry.kind === 'warning') {
    return <div className="line warning">{entry.text}</div>
  }
  if (entry.kind === 'reasoning') {
    return <ReasoningLine entry={entry} />
  }
  const attachments = entry.kind === 'user' ? entry.attachments : undefined
  return (
    <div className={`line ${entry.kind}`}>
      <span className="role">{entry.kind === 'user' ? 'You' : 'Agent'}</span>
      <div className={`bubble ${entry.kind === 'assistant' ? 'chat-markdown' : ''} ${entry.kind === 'assistant' && entry.streaming ? 'streaming' : ''}`}>
        {attachments && attachments.length > 0 && (
          <span className="bubble-attachments">
            {attachments.map((att, i) => (
              <span key={i} className={`attachment ${att.kind}`} title={att.path ?? att.name}>
                {att.kind === 'image' && att.dataUrl ? (
                  <img className="attachment-thumb" src={att.dataUrl} alt={att.name} />
                ) : (
                  <span className="attachment-icon" aria-hidden="true">
                    <PaperClipIcon />
                  </span>
                )}
                <span className="attachment-name">{att.name}</span>
              </span>
            ))}
          </span>
        )}
        {entry.kind === 'assistant' ? (
          <ReplyContent entry={entry} />
        ) : (
          entry.text
        )}
        {entry.kind === 'user' && entry.recipes && entry.recipes.length > 0 && (
          <span className="bubble-attachments recipe-bubble-chips">
            {entry.recipes.map((name, i) => (
              <span key={i} className="attachment recipe-chip" title="Recipe attached to this message">
                <span className="attachment-icon" aria-hidden="true">
                  <BookOpenIcon />
                </span>
                <span className="attachment-name">{name}</span>
              </span>
            ))}
          </span>
        )}
      </div>
    </div>
  )
}

// The Pantry: a slide-over that showcases every tool/skill in the Market and
// lets the user stock (enable), unstock (disable), or remove them. Changes are
// persisted to config/servers.json and hot-applied by the main process.
function Pantry({
  onClose,
  onChanged
}: {
  onClose: () => void
  onChanged: () => void
}): JSX.Element {
  const [catalog, setCatalog] = useState<CatalogEntry[]>([])
  const [servers, setServers] = useState<McpServerState[]>([])
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('All')
  const [busyId, setBusyId] = useState<string | null>(null)

  function refresh(): void {
    window.api.listCatalog().then(setCatalog).catch(() => setCatalog([]))
    window.api.listServers().then(setServers).catch(() => setServers([]))
  }

  useEffect(refresh, [])

  // Reflect background reconnects live: when the main process brings an
  // enabled-but-disconnected server online (e.g. the Lemonade Gateway after its
  // server starts), re-pull server states so a card that showed "can't reach
  // this server" flips to connected on its own, without a manual toggle.
  useEffect(() => {
    return window.api.onServersChanged(() => {
      window.api.listServers().then(setServers).catch(() => setServers([]))
    })
  }, [])

  const stateOf = (id: string): McpServerState | undefined => servers.find((s) => s.id === id)

  // Servers configured by hand that aren't part of the shipped Market.
  const custom = servers.filter((s) => !catalog.some((c) => c.id === s.id))

  const categories = ['All', ...Array.from(new Set(catalog.map((c) => c.category)))]

  const q = query.trim().toLowerCase()
  const visible = catalog.filter((c) => {
    if (category !== 'All' && c.category !== category) return false
    if (!q) return true
    return (
      c.name.toLowerCase().includes(q) ||
      c.blurb.toLowerCase().includes(q) ||
      c.category.toLowerCase().includes(q)
    )
  })

  async function run(op: Promise<McpServerState[]>, id: string): Promise<void> {
    setBusyId(id)
    try {
      setServers(await op)
      onChanged()
    } catch (err) {
      console.error('[pantry] operation failed:', err)
      refresh()
    } finally {
      setBusyId(null)
    }
  }

  const stockedCount = servers.filter((s) => s.enabled).length

  return (
    <div className="pantry-overlay" onClick={onClose}>
      <aside className="pantry" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <div>
            <h2><ArchiveBoxIcon /> The Pantry</h2>
            <p className="pantry-sub">Stock your stand with tools &amp; skills · {stockedCount} stocked</p>
          </div>
          <button className="pantry-close" onClick={onClose} aria-label="Close" title="Close">
            <XMarkIcon />
          </button>
        </header>

        <div className="pantry-search">
          <input
            type="text"
            placeholder="Search the Market…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
        </div>

        <div className="pantry-cats">
          {categories.map((c) => (
            <button
              key={c}
              className={`cat-pill ${category === c ? 'active' : ''}`}
              onClick={() => setCategory(c)}
            >
              {c}
            </button>
          ))}
        </div>

        <div className="pantry-list">
          {visible.length === 0 && <div className="pantry-empty">No tools match “{query}”.</div>}
          {visible.map((entry) => (
            <PantryCard
              key={entry.id}
              entry={entry}
              state={stateOf(entry.id)}
              busy={busyId === entry.id}
              onConfigure={(opts) => run(window.api.configureServer(entry.id, opts), entry.id)}
              onRemove={() => run(window.api.removeServer(entry.id), entry.id)}
            />
          ))}

          {custom.length > 0 && (
            <>
              <div className="pantry-section">Custom (from servers.json)</div>
              {custom.map((s) => (
                <div key={s.id} className="pantry-card">
                  <div className="card-main">
                    <div className="card-title">
                      <span className="card-name">{s.id}</span>
                      <span className="badge">{s.transport}</span>
                    </div>
                    <p className="card-blurb">Hand-configured server.</p>
                    <ServerStatusRow state={s} />
                  </div>
                  <div className="card-actions">
                    <button
                      className={s.enabled ? 'btn-off' : 'btn-on'}
                      disabled={busyId === s.id}
                      onClick={() =>
                        run(window.api.configureServer(s.id, { enabled: !s.enabled }), s.id)
                      }
                    >
                      {s.enabled ? 'Disable' : 'Enable'}
                    </button>
                    <button
                      className="btn-remove"
                      disabled={busyId === s.id}
                      onClick={() => run(window.api.removeServer(s.id), s.id)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </>
          )}
        </div>

        <footer className="pantry-foot">
          Only stock tools you trust , their actions run with this app's privileges.
        </footer>
      </aside>
    </div>
  )
}

function ServerStatusRow({ state }: { state: McpServerState | undefined }): JSX.Element | null {
  if (!state || !state.enabled) return null
  if (state.error) {
    // A bare "fetch failed" (or a raw ECONNREFUSED/ENOTFOUND) from an HTTP server
    // means the endpoint couldn't be reached at all , the server is down, on a
    // different port, or its gateway isn't exposed , which is opaque to a user.
    // Swap it for a plain-language hint, keeping the raw error on hover for
    // debugging. The Lemonade Gateway is a common case: chat works on /api/v1
    // while the separate /mcp gateway isn't running.
    const unreachable =
      state.transport === 'http' && /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i.test(state.error)
    if (unreachable) {
      return (
        <div className="card-status err" title={state.error}>
          Can't reach this server.{' '}
          {state.id === 'lemonade'
            ? 'Make sure your Lemonade server is running and its /mcp gateway is enabled, then toggle this entry off and on.'
            : 'Check that the server is running at its configured URL, then toggle this entry off and on.'}
        </div>
      )
    }
    return <div className="card-status err">Failed to connect: {state.error}</div>
  }
  if (state.connected)
    return (
      <div className="card-status ok">
        ● Stocked · {state.toolCount} tool{state.toolCount === 1 ? '' : 's'}
      </div>
    )
  return <div className="card-status">Enabled , connecting…</div>
}

function PantryCard({
  entry,
  state,
  busy,
  onConfigure,
  onRemove
}: {
  entry: CatalogEntry
  state: McpServerState | undefined
  busy: boolean
  onConfigure: (opts: { enabled: boolean; path?: string; options?: OptionValues }) => void
  onRemove: () => void
}): JSX.Element {
  const [path, setPath] = useState('')
  const [picking, setPicking] = useState(false)

  const configured = Boolean(state)
  const enabled = state?.enabled ?? false
  const isPathBased = Boolean(entry.needsPath)

  // Option values being edited. Start from the platform defaults, then follow
  // whatever the configured server is actually using.
  const entryOptions = entry.options ?? []
  const defaults = useMemo<OptionValues>(() => {
    const out: OptionValues = {}
    for (const o of entryOptions) out[o.id] = o.defaultByPlatform?.[window.api.platform] ?? o.default
    return out
  }, [entry])
  const [optionValues, setOptionValues] = useState<OptionValues>(defaults)
  const savedOptions = JSON.stringify(state?.options ?? {})
  useEffect(() => {
    setOptionValues({ ...defaults, ...(JSON.parse(savedOptions) as OptionValues) })
  }, [defaults, savedOptions])
  const optionsChanged =
    configured && entryOptions.some((o) => optionValues[o.id] !== (state?.options?.[o.id] ?? defaults[o.id]))

  // Once configured, seed the field with the folder the server is actually
  // using so the user can see and change it (rather than it disappearing).
  useEffect(() => {
    if (state?.path) setPath(state.path)
  }, [state?.path])

  const currentPath = state?.path ?? ''
  const pathChanged = isPathBased && configured && path.trim() !== '' && path.trim() !== currentPath

  async function browse(): Promise<void> {
    setPicking(true)
    try {
      const chosen = await window.api.pickPath(entry.pathKind ?? 'folder')
      if (chosen) setPath(chosen)
    } finally {
      setPicking(false)
    }
  }

  return (
    <div className={`pantry-card ${enabled ? 'is-on' : ''}`}>
      <div className="card-main">
        <div className="card-title">
          <span className="card-name">{entry.name}</span>
          <span className="badge">{entry.category}</span>
          {entry.recommended && <span className="badge rec"><StarIcon /> Recommended</span>}
        </div>
        <p className="card-blurb">{entry.blurb}</p>
        <ServerStatusRow state={state} />

        {isPathBased && (
          <div className="card-path">
            <label>{entry.pathLabel ?? 'Path'}</label>
            <div className="card-path-row">
              <input
                type="text"
                value={path}
                placeholder={entry.pathKind === 'file' ? 'Choose a file…' : 'Choose a folder…'}
                onChange={(e) => setPath(e.target.value)}
              />
              <button className="btn-browse" disabled={picking} onClick={() => void browse()}>
                Browse…
              </button>
            </div>
            {configured && (
              <div className="card-path-current">
                Current: <code>{currentPath || '(none)'}</code>
                {pathChanged && (
                  <button
                    className="btn-on btn-inline"
                    disabled={busy}
                    onClick={() => onConfigure({ enabled, path: path.trim() })}
                  >
                    {busy ? 'Updating…' : 'Update folder'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {entryOptions.length > 0 && (
          <div className="card-options">
            {entryOptions.map((o) => {
              const picked = o.choices?.find((c) => c.value === optionValues[o.id])
              const hint = o.type === 'select' ? picked?.hint ?? o.hint : o.hint
              return (
                <div key={o.id} className="card-option">
                  {o.type === 'toggle' ? (
                    <label className="card-option-toggle">
                      <input
                        type="checkbox"
                        checked={optionValues[o.id] === true}
                        onChange={(e) => setOptionValues({ ...optionValues, [o.id]: e.target.checked })}
                      />
                      {o.label}
                    </label>
                  ) : (
                    <label className="card-option-select">
                      <span>{o.label}</span>
                      <select
                        value={String(optionValues[o.id])}
                        onChange={(e) => setOptionValues({ ...optionValues, [o.id]: e.target.value })}
                      >
                        {(o.choices ?? []).map((c) => (
                          <option key={c.value} value={c.value}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {hint && <div className="card-option-hint">{hint}</div>}
                </div>
              )
            })}
            {optionsChanged && (
              <button
                className="btn-on btn-inline"
                disabled={busy}
                onClick={() => onConfigure({ enabled, options: optionValues })}
              >
                {busy ? 'Updating…' : 'Apply settings'}
              </button>
            )}
          </div>
        )}

        {entry.homepage && (
          <a className="card-link" href={entry.homepage} target="_blank" rel="noreferrer">
            Learn more <PopOutIcon />
          </a>
        )}
      </div>

      <div className="card-actions">
        {!configured && (
          <button
            className="btn-on"
            disabled={busy || (isPathBased ? !path.trim() : false)}
            onClick={() =>
              onConfigure({
                enabled: true,
                path: path.trim() || undefined,
                options: entryOptions.length > 0 ? optionValues : undefined
              })
            }
          >
            {busy ? 'Adding…' : 'Add'}
          </button>
        )}
        {configured && (
          <>
            <button
              className={enabled ? 'btn-off' : 'btn-on'}
              disabled={busy}
              onClick={() => onConfigure({ enabled: !enabled })}
            >
              {enabled ? 'Disable' : 'Enable'}
            </button>
            <button className="btn-remove" disabled={busy} onClick={onRemove}>
              Remove
            </button>
          </>
        )}
      </div>
    </div>
  )
}

// --- The Napkin -------------------------------------------------------------
// A side panel that enriches replies with rich artifacts (code the user can
// copy, rendered Markdown, Mermaid diagrams, SVG, images) and multiple-choice
// clarifying prompts. The model drives it via the built-in show_napkin /
// ask_napkin tools. All model-authored markup is sanitized before it touches
// the DOM; raw HTML and live browsing are intentionally not supported.

function NapkinPanel({
  napkin,
  choice,
  theme,
  onChoose,
  onClose,
  onOpenFolder,
  isAutoCreated
}: {
  napkin: Napkin | null
  choice: { id: string; title: string; prompt: string; choices: NapkinChoice[] } | null
  theme: Theme
  onChoose: (choiceId: string) => void
  onClose: () => void
  onOpenFolder?: (path: string) => void
  isAutoCreated?: boolean
}): JSX.Element {
  const [copied, setCopied] = useState(false)
  // Only text-based artifacts have a copyable source; images don't.
  // Also hide copy for auto-created file save napkins
  const canCopy = napkin !== null && napkin.kind !== 'image' && !isAutoCreated

  async function copySource(): Promise<void> {
    if (!napkin) return
    try {
      await navigator.clipboard.writeText(napkin.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard access denied; leave the button state unchanged.
    }
  }

  return (
    <aside className="napkin-panel">
      <header className="napkin-head">
        <div className="napkin-head-titles">
          <span className="napkin-brand"><DocumentTextIcon /> Napkin</span>
          {napkin && <span className="napkin-title">{napkin.title}</span>}
        </div>
        <div className="napkin-head-actions">
          {napkin && napkin.folderPath && onOpenFolder && (
            <button
              className="napkin-folder"
              onClick={() => onOpenFolder(napkin.folderPath!)}
              aria-label="Open folder in explorer"
              title="Open folder in explorer"
            >
              <FolderOpenIcon />
            </button>
          )}
          {canCopy && (
            <button
              className="napkin-copy"
              onClick={() => void copySource()}
              title="Copy the source"
            >
              {copied ? <>Copied <CheckIcon /></> : 'Copy'}
            </button>
          )}
          <button
            className="pantry-close"
            onClick={onClose}
            aria-label="Close napkin"
            title="Close"
          >
            <XMarkIcon />
          </button>
        </div>
      </header>
      <div className="napkin-body">
        {choice && <NapkinChoicePrompt choice={choice} onChoose={onChoose} />}
        {napkin && (
          <NapkinContent
            // Chats saved by older versions start this napkin with a folder emoji.
            napkin={isAutoCreated ? { ...napkin, content: napkin.content.replace(/^📂 /, '') } : napkin}
            theme={theme}
          />
        )}
        {!choice && !napkin && <div className="napkin-empty">Nothing on the napkin.</div>}
      </div>
    </aside>
  )
}

// The clarify prompt: renders the question and one button per option. Picking
// one unblocks the waiting agent loop via onChoose.
function NapkinChoicePrompt({
  choice,
  onChoose
}: {
  choice: { id: string; title: string; prompt: string; choices: NapkinChoice[] }
  onChoose: (choiceId: string) => void
}): JSX.Element {
  return (
    <div className="napkin-choice">
      <div className="napkin-choice-title">{choice.title}</div>
      <p className="napkin-choice-prompt">{choice.prompt}</p>
      <div className="napkin-choice-options">
        {choice.choices.map((c) => (
          <button key={c.id} className="napkin-choice-btn" onClick={() => onChoose(c.id)}>
            {c.label}
          </button>
        ))}
      </div>
    </div>
  )
}

// Dispatches to the right renderer for the artifact's kind.
function NapkinContent({ napkin, theme }: { napkin: Napkin; theme: Theme }): JSX.Element {
  if (napkin.kind === 'code') return <CodeNapkin napkin={napkin} />
  if (napkin.kind === 'image') return <ImageNapkin napkin={napkin} />
  if (napkin.kind === 'mermaid') return <MermaidNapkin napkin={napkin} theme={theme} />
  if (napkin.kind === 'svg') return <SvgNapkin napkin={napkin} />
  return <MarkdownNapkin napkin={napkin} />
}

function CodeNapkin({ napkin }: { napkin: Napkin }): JSX.Element {
  return (
    <pre className="napkin-code">
      <code data-lang={napkin.language ?? 'text'}>{napkin.content}</code>
    </pre>
  )
}

// Markdown is parsed to HTML and then sanitized, since it comes from the model.
function MarkdownNapkin({ napkin }: { napkin: Napkin }): JSX.Element {
  const html = useMemo(
    () => DOMPurify.sanitize(marked.parse(napkin.content) as string),
    [napkin.content]
  )
  return <div className="napkin-md" dangerouslySetInnerHTML={{ __html: html }} />
}

// Raw SVG is sanitized with DOMPurify's SVG profile before it's injected, so
// scripts/foreignObject/event handlers in model output can't execute.
function SvgNapkin({ napkin }: { napkin: Napkin }): JSX.Element {
  const html = useMemo(
    () => DOMPurify.sanitize(napkin.content, { USE_PROFILES: { svg: true, svgFilters: true } }),
    [napkin.content]
  )
  return <div className="napkin-svg" dangerouslySetInnerHTML={{ __html: html }} />
}

function ImageNapkin({ napkin }: { napkin: Napkin }): JSX.Element {
  const mime =
    napkin.mimeType && /^image\/[a-z0-9.+-]+$/i.test(napkin.mimeType)
      ? napkin.mimeType
      : 'image/png'
  const src = `data:${mime};base64,${napkin.content.replace(/\s+/g, '')}`
  return (
    <div className="napkin-img-wrap">
      <img className="napkin-img" src={src} alt={napkin.alt ?? napkin.title} />
    </div>
  )
}

// Mermaid is loaded lazily (it's heavy) and rendered to a sanitized SVG string
// using the strict security level, so diagram source can't inject scripts.
function MermaidNapkin({ napkin, theme }: { napkin: Napkin; theme: Theme }): JSX.Element {
  const [svg, setSvg] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setSvg(null)
    setError(null)
    void (async () => {
      try {
        const mermaid = (await import('mermaid')).default
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: theme === 'dark' ? 'dark' : 'default'
        })
        const id = `napkin-mermaid-${Math.random().toString(36).slice(2)}`
        const rendered = await mermaid.render(id, napkin.content)
        if (!cancelled) setSvg(rendered.svg)
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [napkin.content, theme])

  if (error) {
    return (
      <div className="napkin-mermaid-err">
        <p>Couldn&apos;t render the diagram: {error}</p>
        <pre className="napkin-code">
          <code>{napkin.content}</code>
        </pre>
      </div>
    )
  }
  if (!svg) return <div className="napkin-empty">Rendering diagram…</div>
  return <div className="napkin-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
}

// Modal for creating a napkin manually. User picks a kind (code, markdown, etc.)
// and fills in content. Auto-populates smart defaults for diagram types (mermaid, svg).
function NapkinCreatorModal({
  defaultTitle,
  onClose,
  onCreateNapkin
}: {
  defaultTitle: string
  onClose: () => void
  onCreateNapkin: (napkin: Napkin) => void
}): JSX.Element {
  const [selectedKind, setSelectedKind] = useState<NapkinKind>('code')
  const [title, setTitle] = useState(defaultTitle)
  const [content, setContent] = useState('')

  const kinds: NapkinKind[] = ['code', 'markdown', 'mermaid', 'svg', 'image']

  // Smart defaults for diagram types
  const getDefaultContent = (kind: NapkinKind): string => {
    if (kind === 'mermaid') {
      return 'graph TD\n  A[Start] --> B[Process]\n  B --> C{Decision}\n  C -->|Yes| D[End]\n  C -->|No| B'
    }
    if (kind === 'svg') {
      return '<svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">\n  <circle cx="100" cy="100" r="80" fill="#f39c12" stroke="#333" stroke-width="2"/>\n  <text x="100" y="105" text-anchor="middle" font-size="20" font-weight="bold">SVG</text>\n</svg>'
    }
    return ''
  }

  function handleKindChange(kind: NapkinKind): void {
    setSelectedKind(kind)
    // Auto-populate content for mermaid and svg
    if (kind === 'mermaid' || kind === 'svg') {
      setContent(getDefaultContent(kind))
    } else {
      setContent('')
    }
  }

  function handleCreate(): void {
    const napkin: Napkin = {
      title: title.trim() || defaultTitle,
      kind: selectedKind,
      content: content.trim(),
      language: selectedKind === 'code' ? 'js' : undefined,
      mimeType: selectedKind === 'image' ? 'image/png' : undefined
    }
    onCreateNapkin(napkin)
  }

  return (
    <div className="napkin-creator-overlay" onClick={onClose}>
      <div className="napkin-creator-modal" onClick={(e) => e.stopPropagation()}>
        <div className="creator-head">
          <h2 className="creator-title">New Napkin</h2>
          <button className="creator-close" onClick={onClose} aria-label="Close">
            <XMarkIcon />
          </button>
        </div>

        <div className="creator-body">
          <div className="creator-label">
            <span>Title</span>
            <input
              type="text"
              placeholder="My artifact"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCreate()
              }}
            />
          </div>

          <div className="creator-label">
            <span>Type</span>
            <div className="creator-kinds">
              {kinds.map((kind) => (
                <button
                  key={kind}
                  className={`kind-btn ${selectedKind === kind ? 'active' : ''}`}
                  onClick={() => handleKindChange(kind)}
                >
                  {kind}
                </button>
              ))}
            </div>
          </div>

          <div className="creator-label">
            <span>Content</span>
            <textarea
              placeholder={
                selectedKind === 'code'
                  ? 'function hello() {\n  return "world"\n}'
                  : selectedKind === 'markdown'
                    ? '# Hello\n\nSome **markdown** content'
                    : selectedKind === 'mermaid'
                      ? 'Edit the diagram…'
                      : selectedKind === 'svg'
                        ? 'Edit the SVG…'
                        : 'Paste image data URL or base64 encoded PNG'
              }
              value={content}
              onChange={(e) => setContent(e.target.value)}
            />
          </div>
        </div>

        <div className="creator-actions">
          <button className="creator-btn cancel" onClick={onClose}>
            Cancel
          </button>
          <button className="creator-btn primary" onClick={handleCreate}>
            Create Napkin
          </button>
        </div>
      </div>
    </div>
  )
}

