// Types shared between the Electron main process and the React renderer.
// Keep this file dependency-free so both build targets can import it.

import type { SessionBroadcast, SessionCommand, SessionCommandResult, SessionSnapshot } from './session-protocol'
import type { ServerInfo, ServerKind, ServerType } from './servers'
import type { RemoteCommand, RemoteState } from './remote'

export type Role = 'system' | 'user' | 'assistant' | 'tool'

/** A plain-text segment of a multi-part message. */
export interface TextContentPart {
  type: 'text'
  text: string
}

/** An image segment of a multi-part message, shown to vision-capable models.
 * `url` is a data URL (`data:<mime>;base64,...`) so the image travels inline. */
export interface ImageContentPart {
  type: 'image_url'
  image_url: { url: string }
}

/** One part of a multimodal user message (text or image). Used when the user
 * attaches pictures so a vision model can see them alongside the prompt. */
export type MessageContentPart = TextContentPart | ImageContentPart

export interface ChatMessage {
  role: Role
  /** Plain string for normal turns, or an array of parts when a user message
   * carries attached images for a vision model. */
  content: string | MessageContentPart[]
  /** Present on assistant turns that requested tools; opaque passthrough. */
  tool_calls?: unknown
  /** Present on tool-result turns. */
  tool_call_id?: string
  name?: string
}

/** A file or image the user attached to a message so the agent can work on it.
 * Images can be shown to a vision model and previewed inline; any file dragged
 * from disk carries its absolute `path` so the agent's filesystem tools can
 * open it. */
export interface MessageAttachment {
  /** Base file name for display, e.g. "diagram.png". */
  name: string
  /** 'image' when it can be previewed / shown to a vision model, else 'file'. */
  kind: 'image' | 'file'
  /** Absolute path on disk, when known (items dragged/pasted from the OS). */
  path?: string
  /** For images: a data URL used for the thumbnail and, when sent to a vision
   * model, the image content itself. */
  dataUrl?: string
  /** MIME type, when known. */
  mimeType?: string
  /** Size in bytes, when known. */
  size?: number
}

/** One step in the agent's working plan for a multi-step task. The model
 * creates and revises the whole list via the built-in `update_plan` tool; the
 * UI renders it as a live checklist. */
export interface PlanStep {
  /** Short imperative description of the step, e.g. "Read the config file". */
  title: string
  /** Lifecycle state, driven by the model as it works through the plan. */
  status: 'pending' | 'in-progress' | 'completed'
}

/** How far the agent goes on its own in a chat. `check-in` answers a message sent
 * mid-task and then waits, `plan` changes nothing until a plan is approved, and
 * `hands-free` answers and carries on. */
export type AgentMode = 'check-in' | 'plan' | 'hands-free'

/** The modes an approved plan can be carried out in. */
export type RunMode = Exclude<AgentMode, 'plan'>

/** `draft` waits for approval, `running` is being worked on, `paused` waits to be
 * continued, `done` has every step checked. */
export type PlanStatus = 'draft' | 'running' | 'paused' | 'done'

/** A chat's current plan, saved with the conversation. */
export interface SavedPlan {
  steps: PlanStep[]
  /** The approach in a sentence or two, shown when the plan is up for approval. */
  summary?: string
  status: PlanStatus
}

/** What a turn is sent with, besides the messages. */
export interface TurnOptions {
  mode: AgentMode
  permissionMode: PermissionMode
  plan: SavedPlan | null
}

/** A tool the agent can call, flattened from all connected MCP servers. */
export interface AgentTool {
  /** Namespaced as `<serverId>__<toolName>` to avoid collisions. */
  qualifiedName: string
  serverId: string
  toolName: string
  description: string
}

/** The kind of content a Napkin panel renders. Raw HTML / live browsing is
 * intentionally excluded: the model emits declarative content the renderer
 * knows how to display safely (sanitized before it ever hits the DOM). */
export type NapkinKind = 'code' | 'markdown' | 'mermaid' | 'svg' | 'image'

/** A rich artifact the agent asks the app to show in the side "Napkin" panel,
 * to enrich a reply beyond plain chat text. Created via the built-in
 * `show_napkin` tool; the loop intercepts the call and surfaces it to the UI. */
export interface Napkin {
  /** Short heading shown at the top of the panel. */
  title: string
  kind: NapkinKind
  /** The payload: source text for code/markdown/mermaid/svg, or base64-encoded
   * bytes (no `data:` prefix) for an image. */
  content: string
  /** Language hint for `kind:'code'` display, e.g. 'ts', 'python'. */
  language?: string
  /** MIME type for `kind:'image'`, e.g. 'image/png'. Defaults to image/png. */
  mimeType?: string
  /** Descriptive alt text for `kind:'image'`. */
  alt?: string
  /** Folder path to open in explorer (shown if napkin came from filesystem tool). */
  folderPath?: string
}

/** One selectable option in an `ask_napkin` clarification prompt. */
export interface NapkinChoice {
  /** Stable id returned to the model when chosen. Defaults to the label. */
  id: string
  /** Human-readable option text shown on the button. */
  label: string
}

/** One entry in config/servers.json. */
export type McpServerConfig =
  | {
      id: string
      transport: 'stdio'
      command: string
      args?: string[]
      env?: Record<string, string>
      enabled: boolean
      note?: string
      /** Tools that change nothing, for a server that does not label them. Filled
       * in from the catalog when connecting, never saved. */
      readOnlyTools?: string[]
    }
  | {
      id: string
      transport: 'http'
      url: string
      headers?: Record<string, string>
      enabled: boolean
      note?: string
    }

/** A browsable tool/skill in the Pantry's Market (config/catalog.json). Enabling
 * one materializes an McpServerConfig in config/servers.json. */
export interface CatalogEntry {
  id: string
  /** Display name shown on the card. */
  name: string
  /** One-line pitch. */
  blurb: string
  /** Grouping/badge, e.g. 'Official', 'Files', 'Web'. */
  category: string
  /** Highlighted as a suggested starter. */
  recommended?: boolean
  transport: 'stdio' | 'http'
  /** stdio template. `args` may contain a `{{path}}` placeholder. */
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** http template. */
  url?: string
  headers?: Record<string, string>
  /** When true, the user must supply a filesystem path before enabling. */
  needsPath?: boolean
  /** Whether the required path is a folder or a single file. */
  pathKind?: 'folder' | 'file'
  /** Label shown next to the path input. */
  pathLabel?: string
  /** Another entry whose folder the path input starts with. */
  pathFrom?: string
  /** Tools that change nothing, for a server that does not label them itself. */
  readOnlyTools?: string[]
  /** Upstream docs link. */
  homepage?: string
  /** User-adjustable settings shown on the Pantry card. Each one maps to extra
   * launcher args appended to the server's `args`. */
  options?: CatalogOption[]
}

/** A user-selected value for each of a catalog entry's options, keyed by
 * option id: the chosen choice `value` for a select, a boolean for a toggle. */
export type OptionValues = Record<string, string | boolean>

/** One user-adjustable setting on a catalog entry. */
export interface CatalogOption {
  id: string
  label: string
  /** Help text shown under the control. */
  hint?: string
  type: 'select' | 'toggle'
  /** `select` only: the mutually exclusive choices. */
  choices?: { value: string; label: string; hint?: string; args: string[] }[]
  /** `toggle` only: args added while the toggle is on. */
  args?: string[]
  /** Initial value: a choice `value` for a select, a boolean for a toggle. */
  default: string | boolean
  /** Overrides `default` per `process.platform` (e.g. `win32`). */
  defaultByPlatform?: Record<string, string | boolean>
}

/** Effective context-window budget for the current chat model, surfaced so the
 * UI can show it and the agent can warn before a request overflows it. */
export interface ContextInfo {
  /** The chat model the sizes refer to. */
  model: string
  /** Effective context window (tokens) used for budgeting. */
  contextSize: number
  /** The model's hard maximum context window, when the server reports it. Used
   * as the upper bound when the user changes the runtime context size. */
  maxContextWindow?: number
  /** Tokens held back for the model's reply (not usable by the prompt). */
  reserve: number
  /** Hard cap on the reply length (max_completion_tokens) sent to the server.
   * Bounds runaway reasoning/output. 0 means no cap (server default). */
  maxCompletionTokens: number
  /** Where `contextSize` came from: an explicit override, the loaded model's
   * runtime `ctx_size` reported by the server, or the built-in fallback. */
  source: 'override' | 'server' | 'default'
}

/** Per-category estimate of how the current conversation fills the model's
 * context window, for the live usage indicator. Token counts are approximate
 * (the same ~4-chars-per-token heuristic the budget check uses). */
export interface ContextBreakdown {
  /** The chat model these figures refer to. */
  model: string
  /** Effective context window (tokens). */
  contextSize: number
  /** Tokens held back for the reply. */
  reserve: number
  /** Total estimated prompt tokens for the next request. */
  usedTokens: number
  /** Per-category token estimates that sum (with `other`) to `usedTokens`. */
  categories: {
    /** System prompt / persona and any folded-in summary. */
    systemInstructions: number
    /** JSON schemas for the connected MCP tools. */
    toolDefinitions: number
    /** User and assistant chat turns. */
    messages: number
    /** `role:"tool"` results returned to the model. */
    toolResults: number
    /** Serialization overhead not attributable to a category above. */
    other: number
  }
}

/** A model the Lemonade server knows about, for the model picker. */
export interface ModelInfo {
  /** Model id, e.g. `Qwen3-1.7B-GGUF`. */
  id: string
  /** Shorter name to show, when the id is unwieldy (a file path). */
  name?: string
  /** Modality/type reported by the server: 'llm', 'tts', 'image', etc. */
  type: string
  /** Capability labels from the server, e.g. 'tool-calling', 'reasoning'. */
  labels: string[]
  /** The model's maximum context window, when reported. */
  maxContextWindow?: number
  /** Approx download size in GB, when reported. */
  sizeGb?: number
  /** Whether the model is downloaded locally. */
  downloaded: boolean
  /** Whether the server currently has this model loaded. */
  loaded: boolean
  /** True when labels indicate tool-calling \u2014 best for the agent loop. */
  agentReady: boolean
  /** The server doesn't say whether this model can call tools. */
  toolsUnknown?: boolean
  /** True for Omni models \u2014 highlighted and recommended for agentic use. */
  omni: boolean
  /** For Omni collections: names of the component models bundled together. */
  components?: string[]
  /** For Omni collections: a per-collection persona/system prompt, if any. */
  systemPrompt?: string
  /** True when the app is currently configured to chat with this model. */
  active: boolean
}

/** What the Lemonade server is doing right now, read from its /health. */
export interface ServerActivity {
  online: boolean
  /** Loaded models the server reports as busy or streaming. */
  busy: { model: string; type?: string }[]
}

/** Result of a force stop of the app's own inference requests. */
export interface ForceStopResult {
  /** Agent turns, pours, transcriptions and streams that were aborted. */
  aborted: number
  /** Models the server still reported busy after the abort settled. */
  stillBusy: string[]
}

/** Progress snapshot for a model download job. */
export interface DownloadJob {
  /** Stable download id, e.g. `model:Qwen3-4B-GGUF`; used with the control API. */
  id: string
  /** The server's model name this job downloads. */
  modelName: string
  /** Lifecycle state of the download. */
  status: 'downloading' | 'paused' | 'cancelled' | 'completed' | 'error'
  /** Whether the download worker is still active. */
  running: boolean
  /** Overall progress across all of the job's files (0–100). */
  percent: number
  /** Total bytes downloaded across the whole job so far. */
  bytesDownloaded: number
  /** Expected bytes across the files reported so far (0 until resolved). */
  bytesTotal: number
  /** 1-based index of the file currently downloading, when reported. */
  fileIndex?: number
  /** Number of files in the job, when reported. */
  totalFiles?: number
  /** True once every file has downloaded successfully. */
  complete: boolean
  /** Populated only for failed jobs. */
  error?: string
}

/** Live state of a configured server, merged with catalog metadata in the UI. */
export interface McpServerState {
  id: string
  enabled: boolean
  transport: 'stdio' | 'http'
  /** Whether it's currently connected (only meaningful when enabled). */
  connected: boolean
  /** Number of tools it currently contributes. */
  toolCount: number
  /** For path-based stdio servers, the folder/file currently configured. */
  path?: string
  /** For servers whose catalog entry has options, the values currently in use. */
  options?: OptionValues
  /** Populated when the last connection attempt failed. */
  error?: string
}

/** How the user answered a tool-approval prompt. `always` allows that function,
 * and `always-server` every function of its server, for the rest of the chat. */
export type ApprovalDecision = 'approve' | 'deny' | 'always' | 'always-server'

/** The footer's Permissions menu: ask for every call, ask once per Pantry server
 * in each chat, or never ask. */
export type PermissionMode = 'manual' | 'ask-per-tool' | 'allow-all'

/** One rendered line in the chat transcript. Mirrors the renderer's visual
 * stream (chat turns + tool activity + notices) so a saved conversation can be
 * restored exactly as it looked, not just as the model saw it. Kept here so both
 * processes can persist/round-trip it. */
export type TranscriptEntry =
  | { kind: 'user'; text: string; attachments?: MessageAttachment[]; recipes?: string[]; recipeIds?: string[] }
  | { kind: 'assistant'; text: string; streaming?: boolean; stats?: TurnStats }
  // The model's chain-of-thought, shown as a live-streaming block that collapses
  // to a one-line summary once the turn moves on. Kept in the visual transcript
  // (so it persists/restores) but not in model history. `streaming` is transient
  // UI state , true only while the thought is still being written; it is absent
  // (falsy) on persisted/restored entries, which always render collapsed.
  | { kind: 'reasoning'; text: string; streaming?: boolean }
  | {
      kind: 'tool'
      label: string
      detail: string
      callId?: string
      input?: string
      durationMs?: number
      ok?: boolean
      undoToken?: string
      fileDiff?: string
      filePath?: string
      fileWarning?: string
    }
  | { kind: 'plan'; steps: PlanStep[] }
  | { kind: 'napkin'; napkin: Napkin }
  | { kind: 'warning'; text: string }
  | { kind: 'error'; text: string }

/** Lightweight metadata for a saved conversation, used to populate the history
 * sidebar without loading every full transcript. */
export interface SessionSummary {
  id: string
  /** Auto-generated (or user-edited) short title. */
  title: string
  createdAt: number
  updatedAt: number
  /** Number of model-facing messages, for a rough size hint in the list. */
  messageCount: number
  storageStatus?: 'recovered' | 'unreadable'
  pinned?: boolean
  /** The last saved turn had started but had not finished. */
  interrupted?: boolean
  /** Set on a conversation saved by a Pitcher run: how the pour ended. */
  pourStatus?: 'ok' | 'error' | 'stopped'
  pitcherRun?: PitcherRun
}

/** A fully persisted conversation: both what the model sees (`history`) and what
 * the user saw (`entries`), plus any compaction summary already folded in. */
export interface StoredSession extends SessionSummary {
  /** The chat model active when the session was last used. */
  model?: string
  /** Model-facing messages (includes tool_calls / tool results). */
  history: ChatMessage[]
  /** The visual transcript, for faithful restore. */
  entries: TranscriptEntry[]
  /** Index of the last message copied by "Branch from here". */
  branchPoint?: number
  /** The most recent compaction summary, if the conversation was compacted. */
  summary?: string
  /** The chat's agent mode; older files have none (Check in). */
  mode?: AgentMode
  /** The chat's plan, null when it has none. Older files have no field at all and
   * may hold an unfinished plan pinned in `history`. */
  plan?: SavedPlan | null
}

/** A saved, reusable procedure ("recipe", SKILL.md-style) the agent can follow
 * to resolve a repeatable task faster. Stored as `recipes/<id>/SKILL.md`. */
export interface Recipe {
  /** Stable kebab-case id, also the folder name. */
  id: string
  name: string
  /** One-line summary of what it does and when to use it, shown in the picker. */
  description: string
  /** The markdown instructions. */
  body: string
  /** Disabled recipes are kept but can't be attached to a message or Pitcher. */
  enabled: boolean
}

/** How a Pitcher fires. `on-open` runs once per app launch; `daily`, `weekly`
 * and `monthly` run at a local "HH:MM" (and catch up on launch if the most recent
 * fire was missed while the app was closed); `interval` repeats every N minutes
 * while the app is open. */
export type PitcherTrigger =
  | { type: 'on-open' }
  | { type: 'folder'; path: string }
  | { type: 'daily'; at: string } // "HH:MM", 24-hour local time
  | { type: 'weekly'; days: number[]; at: string } // days: 0=Sunday..6=Saturday
  | { type: 'monthly'; day: number; at: string } // day 1-31; short months use their last day
  | { type: 'interval'; everyMinutes: number }

/** Where a finished pour is served. File output is a v2 concern. */
export type PitcherOutput = 'napkin' | 'chat'

/** A scheduled task ("Pitcher"): a saved prompt the app pours on a trigger and
 * serves fresh. Stored in config/pitchers.json. */
export interface Pitcher {
  id: string
  /** Display name, also used as the saved-conversation title. */
  name: string
  enabled: boolean
  /** The instruction handed to the agent when the Pitcher pours. */
  prompt: string
  trigger: PitcherTrigger
  output: PitcherOutput
  /** Qualified tool names (`<serverId>__<toolName>`) auto-approved during a
   * pour. Other calls are denied unless a user explicitly approves them. */
  allowedTools: string[]
  waitForApproval?: boolean
  /** Ids of recipes whose instructions are included in every pour, so a
   * scheduled run follows the same procedure each time. */
  recipes?: string[]
  /** Epoch ms of the last successful pour, for catch-up on launch. */
  lastRunAt?: number
  /** Epoch ms of the last user-initiated Stop. Like `lastRunAt`, it marks a
   * daily fire as "handled" so a pour you deliberately stopped isn't caught up
   * and re-run on the next launch. */
  lastStoppedAt?: number
  lastStatus?: 'ok' | 'error' | 'stopped'
  lastError?: string
  /** Saved conversation id of the most recent pour (success OR failure), so the
   * user can open it from the Pitchers panel to see exactly what happened. */
  lastSessionId?: string
}

/** Result of a single pour, returned to the renderer's "Pour now" button. */
export interface PitcherRunResult {
  id: string
  ok: boolean
  /** Saved conversation id, when the pour produced one. */
  sessionId?: string
  error?: string
  /** True when the user hit Stop before the pour finished (not a failure). */
  stopped?: boolean
}

export interface PitcherRun {
  pitcherId: string
  startedAt: number
  durationMs: number
  toolCalls: number
  arrivals?: string[]
  error?: string
}

export interface PitcherApproval {
  id: string
  pitcherId: string
  name: string
  server: string
  tool: string
  args: unknown
  filePreview?: { path: string; diff: string; warning?: string }
  mutationWarning?: string
}

/** Pushed to the renderer as a Pitcher's run state changes. */
export type PitcherEvent =
  | { type: 'pitcher_started'; id: string }
  | { type: 'pitcher_approvals_changed'; approvals: PitcherApproval[] }
  | { type: 'pitcher_watch_error'; id: string; error?: string }
  | {
      type: 'pitcher_finished'
      id: string
      ok: boolean
      sessionId?: string
      error?: string
      stopped?: boolean
    }

/** A model-proposed scheduled task awaiting the user's review in a pre-filled
 * editor. The proposed `allowedTools` are pre-selected for convenience but the
 * user still confirms (and can edit) them before it is saved, so the agent can
 * never silently grant capabilities to an unattended task. */
export interface PitcherProposal {
  name: string
  prompt: string
  trigger: PitcherTrigger
  output: PitcherOutput
  /** Qualified tool names the agent suggests the task needs, pre-checked in the
   * review editor. Only tools that currently exist are included. */
  allowedTools: string[]
}

/** When a message typed into a running turn takes effect: after the current step,
 * right now (cutting the reply short), or once the agent has nothing left to do. */
export type InfluenceMode = 'step' | 'interrupt' | 'followup'

/** Streamed events the main process pushes to the renderer during a turn. */
export type AgentEvent =
  | { type: 'assistant_text'; text: string }
  // User-facing answer text as it arrives. It stays out of history until the
  // model call returns successfully and is replaced by the authoritative reply.
  | { type: 'assistant_text_delta'; text: string }
  | { type: 'assistant_text_reset' }
  // A chunk of the model's chain-of-thought as it streams, surfaced for a live
  // "thinking" preview. Purely for display , never fed back into history.
  | { type: 'reasoning_delta'; text: string }
  // The full, final chain-of-thought for a turn. Marks the live preview done so
  // its panel collapses to a summary. Display only: never fed back into the
  // model-facing history (would bloat the context window) and never spoken by TTS.
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; server: string; tool: string; args: unknown; callId?: string }
  | {
      type: 'tool_result'
      server: string
      tool: string
      ok: boolean
      preview: string
      callId?: string
      args?: unknown
      output?: string
      durationMs?: number
      fileChange?: { path: string; diff: string; undoToken?: string; warning?: string }
    }
  // The chat's plan changed: the model created or revised it via the built-in
  // `update_plan` tool, the user approved it, or the turn ended with it unfinished.
  // `steps` is the full, current checklist (empty when the plan was cleared).
  | { type: 'plan_updated'; steps: PlanStep[]; status?: PlanStatus; summary?: string }
  // Plan first: the model asked to carry out the saved plan. Main is blocked until
  // the client answers the plan prompt.
  | { type: 'plan_approval_request'; id: string; plan: SavedPlan }
  // The agent asked to display a rich artifact in the side Napkin panel via the
  // built-in `show_napkin` tool (code, markdown, a diagram, an SVG, or image).
  | { type: 'napkin_show'; napkin: Napkin }
  // The agent needs the user to pick among choices to clarify the request (the
  // built-in `ask_napkin` tool). Main is blocked awaiting the user's selection;
  // the client must answer the choice to unblock it.
  | { type: 'napkin_choice_request'; id: string; title: string; prompt: string; choices: NapkinChoice[] }
  // The agent proposed a new scheduled task via the built-in `create_pitcher`
  // tool. Main is blocked awaiting review; the renderer opens a pre-filled
  // Pitcher editor and must answer the proposal to unblock it.
  // Never emitted during a pour, so a scheduled task can't schedule more tasks.
  | { type: 'pitcher_proposal_request'; id: string; draft: PitcherProposal }
  // Live per-category context usage for the in-flight turn, so the usage badge
  // reflects the real prompt size (including tool calls/results) while the agent
  // works , not just the committed chat history.
  | { type: 'context_usage'; breakdown: ContextBreakdown }
  // The agent used up its step budget without finishing. Main is blocked
  // awaiting the user's choice; the client must answer the limit prompt
  // to either grant another budget or stop.
  | { type: 'step_limit_request'; id: string; steps: number }
  // Switching to Allow all answered this turn's ordinary approval and limit prompts.
  | { type: 'permission_prompts_answered' }
  // Main is blocked awaiting a decision; the client must answer the approval.
  | {
      type: 'tool_approval_request'
      id: string
      server: string
      tool: string
      args: unknown
      filePreview?: { id: string; path: string; diff: string; warning?: string }
      mutationWarning?: string
      explicit?: boolean
    }
  // Synthesized speech for an assistant turn (base64-encoded audio bytes).
  | { type: 'audio'; format: string; base64: string }
  // Estimated request size relative to the model's context window. `overflow`
  // means the request was blocked before sending to avoid a hard server error.
  | {
      type: 'context_warning'
      estimatedTokens: number
      contextSize: number
      reserve: number
      /** Tokens the prompt may take, when that is less than the window minus the reserve. */
      budget?: number
      overflow: boolean
    }
  // The main process summarized older messages to stay within the context
  // window. `messages` is the new, compacted model-facing history the renderer
  // should adopt in place of what it sent.
  | { type: 'history_compacted'; messages: ChatMessage[] }
  // A queued influence was injected into the turn.
  // The renderer moves it from its queue into the transcript at this point.
  | { type: 'influence_applied'; id: string }
  // The in-flight model completion was aborted by an interrupt. Its partial
  // reply is discarded; the renderer should settle any live reasoning preview.
  | { type: 'completion_interrupted' }
  // A model call or the tool loop hit a recoverable failure and the agent is
  // trying again (`attempt` of `max`). Display-only.
  | { type: 'agent_retry'; attempt: number; max: number; reason: string }
  // The agent did something worth telling the user about (a guard stepped in, the
  // reply cap was raised, ...). Display-only: shown as a warning in the transcript.
  | { type: 'agent_notice'; text: string }
  // The turn's final model-facing history: every assistant tool call and tool
  // result is kept (so "continue" has something to continue from) while the base
  // system prompt is left out. The renderer adopts it in place of what it sent.
  | { type: 'history_sync'; messages: ChatMessage[] }
  | { type: 'error'; message: string }
  // The turn is over. `reason` says why (see DoneReason); `stats` summarises it.
  | { type: 'done'; reason?: DoneReason; stats?: TurnStats }

/** Why a turn ended. `final` is the model finishing its own answer; every other
 * value is an early end the user should be told about. */
export interface AgentLimits {
  maxSteps: number
  stallTimeoutSeconds: number
  toolTimeoutSeconds: number
}

export type DoneReason =
  | 'interrupted'
  | 'final'
  | 'aborted'
  | 'error'
  | 'step_limit'
  | 'failure_streak'
  | 'repeat_guard'
  | 'repetition'
  | 'length'
  | 'overflow'
  | 'empty_reply'
  // Check in: the user's message was answered and work is waiting for their go-ahead.
  | 'paused'

/** What one turn did, for the always-on one-line log and the status notices. */
export interface TurnStats {
  /** Model calls that requested real (non built-in) tools. */
  steps: number
  toolCalls: number
  toolFailures: number
  /** Model calls repeated because the first attempt failed or was cut off. */
  modelRetries: number
  compactions: number
  durationMs: number
  receipt?: TurnReceipt
}

/** Observable work and incomplete calls, recorded from tool results by the app. */
export interface TurnReceipt {
  files: string[]
  pages: string[]
  failures: string[]
  truncated?: boolean
}

/** Severity of a log line, normalized to lower case. The Lemonade server reports
 * Trace…Fatal; the app's own logs use debug / info / warning / error. */
export type LogSeverity = 'trace' | 'debug' | 'info' | 'warning' | 'error' | 'fatal'

/** One line in a log viewer, from either the Lemonade server or the app. */
export interface LogEntry {
  /** Monotonic sequence number within its source; used to de-duplicate and order. */
  seq: number
  /** Display timestamp. For server logs this is the server's own clock; for the
   * app it's the local wall-clock time the line was written. */
  timestamp: string
  severity: LogSeverity
  /** Where the line came from, e.g. `Server` / `Router` / `ModelManager` for
   * lemond, or `mcp` / `agent` / `ui` for the app. */
  tag: string
  /** The message text, without the timestamp / level / tag prefix. */
  message: string
}

/** Pushed to the renderer while the Lemonade server's log stream is open. */
export type ServerLogEvent =
  // Connection state of the log stream itself (not of the server's health).
  | { type: 'status'; state: 'connecting' | 'live' | 'closed'; message?: string }
  // The server's retained backlog, sent once per (re)connect. Replaces the view.
  | { type: 'snapshot'; entries: LogEntry[] }
  // One new line, as the server emits it.
  | { type: 'entry'; entry: LogEntry }

/** Host resource usage from the server's `/system-stats`. Any field is null when
 * the server (or the machine's drivers) doesn't report it. */
export interface SystemStats {
  cpuPercent: number | null
  /** System RAM in use, GiB. */
  memoryGb: number | null
  gpuPercent: number | null
  /** GPU memory in use, GiB (shared system memory on APUs). */
  vramGb: number | null
  /** Total memory of the primary GPU, GiB, when known. */
  vramTotalGb: number | null
  gpuName: string | null
  npuPercent: number | null
}

/** Inference activity from the server's `/stats`: the most recent request plus
 * counters since the server started, and what is streaming right now. */
export interface InferenceStats {
  /** Generation speed of the last request (tokens/s). */
  tokensPerSecond: number | null
  /** Time to first token of the last request, seconds. */
  timeToFirstToken: number | null
  inputTokens: number | null
  outputTokens: number | null
  promptTokens: number | null
  cacheTokens: number | null
  requestCountTotal: number | null
  inputTokensTotal: number | null
  outputTokensTotal: number | null
  /** Streams producing output in the last few seconds. */
  activeRequests: number | null
  /** Estimated combined generation rate of those streams (tokens/s). */
  liveTokensPerSecond: number | null
  /** The last-request figures are this app's own estimates, because the server
   * doesn't keep statistics for that kind of request (Omni collections). */
  estimated: boolean
}

/** One poll of the server's monitoring endpoints. `online` is false when
 * neither answered; a null half means just that endpoint isn't available. */
export interface MonitorSample {
  /** Wall-clock time of the poll, ms since the epoch. */
  time: number
  online: boolean
  system: SystemStats | null
  inference: InferenceStats | null
}

/** The app's own retained log lines, plus the on-disk log file when file
 * logging is enabled (LOG_LEVEL=debug), so the viewer can reveal it. */
export interface AppLogsSnapshot {
  entries: LogEntry[]
  filePath: string | null
}

/** The `window.api` contract exposed by the preload bridge. */
export interface RendererApi {
  connectSessions(initialId: string): Promise<SessionSnapshot>
  sessionCommand(command: SessionCommand): Promise<SessionCommandResult>
  setPermissionModeLock(mode: PermissionMode | null): Promise<void>
  getAgentLimits(): Promise<AgentLimits>
  setAgentLimits(limits: AgentLimits): Promise<void>
  getTrayMode(): Promise<{ enabled: boolean; unavailable: boolean } | null>
  setTrayMode(enabled: boolean): Promise<void>
  getDesktopStartup(): Promise<{
    login: { enabled: boolean; error?: string } | null
    quickAsk: boolean
    quickAskLabel: string
    quickAskError?: string
    linuxWayland: boolean
  }>
  setLaunchAtLogin(enabled: boolean): Promise<{ enabled: boolean; error?: string }>
  setQuickAsk(enabled: boolean): Promise<void>
  onQuickAsk(handler: () => void): () => void
  takeQuickAsk(): Promise<boolean>
  onSessionBroadcast(handler: (update: SessionBroadcast) => void): () => void
  getRemoteState(): Promise<RemoteState>
  remoteCommand(command: RemoteCommand): Promise<RemoteState>
  onRemoteState(handler: (state: RemoteState) => void): () => void
  quitApp(): void
  getInstructions(): Promise<{ root: string | null; global: string; project: string }>
  saveInstructions(root: string | null, global: string, project: string): Promise<void>
  getDataFolder(): Promise<string>
  checkForRelease(): Promise<string | null>
  openReleases(): Promise<void>
  openLemonadeDownload(): Promise<void>
  /** Verbose diagnostic logging flag (LOG_LEVEL=debug), for renderer-side
   * console tracing. Read synchronously at startup. */
  debug: boolean
  /** The OS the app runs on (`process.platform`), for platform-specific defaults. */
  platform: string
  /** Resolve the absolute filesystem path of a dropped/pasted `File`, so items
   * dragged from the OS can be handed to the agent's filesystem tools. Returns
   * an empty string when the file has no on-disk path (e.g. pasted image data). */
  getPathForFile(file: File): string
  listTools(): Promise<AgentTool[]>
  /** Playful "agent is working" phrases for the thinking indicator. */
  getThinkingPhrases(): Promise<string[]>
  /** Fires when a background reconnect sweep changes MCP server connectivity
   * (e.g. the Lemonade Gateway comes online after its server was started later),
   * so the UI can refresh server states and the agent's tool list. Returns an
   * unsubscribe function. */
  onServersChanged(handler: () => void): () => void
  /** Fires when a paired phone has loaded or unloaded a model. */
  onModelsChanged(handler: () => void): () => void
  /** Undo a supported filesystem write/edit made during this app session. */
  undoFileChange(token: string): Promise<void>
  /** Toggle spoken replies (TTS). Returns the effective state. */
  setSpeak(enabled: boolean): Promise<boolean>
  /** Current spoken-reply state, seeded from config at startup. */
  getSpeak(): Promise<boolean>
  /** Transcribe recorded microphone audio (base64-encoded bytes plus its MIME
   * type) to text via the server's speech-to-text model. Returns the recognized
   * text, or an empty string when nothing intelligible was heard. */
  transcribe(audioBase64: string, mimeType: string): Promise<string>
  /** Halt an in-flight transcription started by `transcribe`. */
  cancelTranscribe(): void
  /** App version for the brand tooltip: the semantic version (e.g. 'v0.0.1')
   * in a packaged/installed build, or 'dev' in a local development run. */
  getAppVersion(): Promise<string>
  /** Ping the model server; true when it's reachable and healthy. */
  checkHealth(): Promise<boolean>
  /** What kind of server this is and what it allows. */
  getServerInfo(): Promise<ServerInfo>
  /** Which loaded models the server currently reports as busy or streaming. */
  getServerActivity(): Promise<ServerActivity>
  /** Force stop: abort every inference request the app has open (agent turn,
   * pours, transcription, summaries), then report what the server still runs. */
  forceStop(): Promise<ForceStopResult>
  /** The server connection (address, API key, server type) the app targets. */
  getConnection(): Promise<{ baseUrl: string; apiKey: string; serverType: ServerType }>
  /** Repoint the app at a different server, persist it, and re-probe.
   * Resolves with the saved connection plus its `online` health result.
   * Throws, changing nothing, for an address the app won't use. */
  setConnection(opts: {
    baseUrl: string
    apiKey: string
    serverType: ServerType
  }): Promise<{ baseUrl: string; apiKey: string; serverType: ServerType; online: boolean }>
  /** Effective context-window budget for the current chat model. */
  getContextInfo(): Promise<ContextInfo>
  /** Per-category breakdown of how the given conversation fills the context
   * window, for the live usage indicator. */
  getContextBreakdown(history: ChatMessage[]): Promise<ContextBreakdown>
  /** Summarize older messages on demand (the "Compact Conversation" button).
   * Returns the compacted model-facing history, or null when nothing was
   * safe to fold. */
  compactHistory(history: ChatMessage[]): Promise<ChatMessage[] | null>
  /** Reload the chat model with a new runtime context size (server `/load`).
   * Returns the refreshed context info, or an `error` string on failure. */
  setContextSize(ctxSize: number): Promise<ContextInfo & { error?: string }>
  /** Set the reply-length cap (max_completion_tokens) live; 0 disables it.
   * Returns the refreshed context info reflecting the new cap. */
  setMaxCompletionTokens(tokens: number): Promise<ContextInfo>
  /** Whether the model is allowed to think before answering. */
  getThinking(): Promise<boolean>
  /** Turn model thinking on or off live (no reload). Returns the effective state. */
  setThinking(enabled: boolean): Promise<boolean>
  /** List models the Lemonade server knows about, for the model picker. */
  listModels(): Promise<ModelInfo[]>
  /** Load a model on the server and make it the app's active chat model.
   * Returns the refreshed model list, or throws on failure. */
  loadModel(id: string): Promise<ModelInfo[]>
  /** Unload a model from server memory to free RAM (server `/unload`). Leaves
   * it on disk and doesn't change the active chat model. Returns the refreshed
   * model list, or throws on failure. */
  unloadModel(id: string): Promise<ModelInfo[]>
  /** Start a background download of a model on the server (server-owned job
   * that survives a renderer reload). Returns the job's initial snapshot. */
  downloadModel(id: string): Promise<DownloadJob>
  /** List in-flight/recent server-owned model download jobs, for progress. */
  listDownloads(): Promise<DownloadJob[]>
  /** Pause, cancel, or remove a server-owned model download job. */
  controlDownload(id: string, action: 'pause' | 'cancel' | 'remove'): Promise<void>
  /** Delete a downloaded model from local storage to free up disk space.
   * Returns the refreshed model list, or throws on failure. */
  deleteModel(id: string, server: ServerKind): Promise<ModelInfo[]>
  /** The Market catalogue of installable tools/skills. */
  listCatalog(): Promise<CatalogEntry[]>
  /** Current state of every configured server (enabled or not). */
  listServers(): Promise<McpServerState[]>
  /** Enable/disable a tool (adding it from the catalogue if new). Returns the
   * refreshed server states after reconnecting. */
  configureServer(
    id: string,
    opts: { enabled: boolean; path?: string; options?: OptionValues }
  ): Promise<McpServerState[]>
  /** Remove a configured server entirely. Returns refreshed states. */
  removeServer(id: string): Promise<McpServerState[]>
  /** Open a native picker so the user can choose a folder or file path. */
  pickPath(kind: 'folder' | 'file'): Promise<string | null>
  /** List saved conversations, newest first, for the history sidebar. */
  listSessions(): Promise<SessionSummary[]>
  searchSessions(query: string): Promise<SessionSummary[]>
  exportSession(id: string): Promise<boolean>
  /** List all configured Pitchers (scheduled tasks). */
  listPitchers(): Promise<Pitcher[]>
  /** Create or update a Pitcher, then reschedule. Returns the refreshed list. */
  savePitcher(pitcher: Pitcher): Promise<Pitcher[]>
  /** Delete a Pitcher. Returns the refreshed list. */
  deletePitcher(id: string): Promise<Pitcher[]>
  /** Pour a Pitcher immediately ("Pour now"). */
  runPitcher(id: string): Promise<PitcherRunResult>
  retryPitcher(id: string, sessionId: string): Promise<PitcherRunResult>
  listPitcherApprovals(): Promise<PitcherApproval[]>
  listPitcherWatchErrors(): Promise<Record<string, string>>
  answerPitcherApproval(id: string, approve: boolean): Promise<boolean>
  /** Stop an in-flight pour (scheduled or manual) started for this Pitcher. */
  cancelPitcher(id: string): Promise<void>
  /** Subscribe to Pitcher run-state events. Returns an unsubscribe function. */
  onPitcherEvent(handler: (event: PitcherEvent) => void): () => void
  /** List saved recipes (with bodies), enabled or not. */
  listRecipes(): Promise<Recipe[]>
  /** Create or update a recipe. A recipe without an `id` gets a fresh one.
   * Returns the refreshed list, or throws when the content is invalid. */
  saveRecipe(recipe: Omit<Recipe, 'id'> & { id?: string }): Promise<Recipe[]>
  /** Delete a recipe. Returns the refreshed list. */
  deleteRecipe(id: string): Promise<Recipe[]>
  /** Enable or disable a recipe without deleting it. Returns the refreshed list. */
  setRecipeEnabled(id: string, enabled: boolean): Promise<Recipe[]>
  /** Pick one or more markdown files and import them as recipes. Returns the
   * refreshed list plus per-file problems; null when the picker was cancelled. */
  importRecipes(): Promise<{ recipes: Recipe[]; imported: number; errors: string[] } | null>
  /** Save a recipe as a SKILL.md file via a native save dialog. */
  exportRecipe(id: string): Promise<boolean>
  /** Minimize the window. */
  minimizeWindow(): void
  /** Toggle between maximized and restored. */
  toggleMaximizeWindow(): void
  /** Close the window. */
  closeWindow(): void
  /** Open a folder in Windows Explorer (or equivalent file manager). */
  openFolderInExplorer(folderPath: string): Promise<void>
  /** The app's own retained log lines (main process + UI console) and, when file
   * logging is on, the path of the log file. */
  getAppLogs(): Promise<AppLogsSnapshot>
  /** Receive each new app log line as it is written. Subscribing starts the
   * live feed in the main process; the returned function stops it. */
  onAppLog(handler: (entry: LogEntry) => void): () => void
  /** Reveal the app's log file in the OS file manager. Resolves false when file
   * logging is off (there is no file to show). */
  revealAppLogFile(): Promise<boolean>
  /** Stream the Lemonade server's own logs (its `/logs/stream` WebSocket). The
   * main process opens the connection (the renderer's CSP can't) and relays a
   * status event, the server's backlog, then each new line. The returned
   * function closes the stream. */
  onServerLog(handler: (event: ServerLogEvent) => void): () => void
  /** Poll the Lemonade server's resource and inference statistics about once a
   * second while subscribed. The returned function stops the polling. */
  onMonitorSample(handler: (sample: MonitorSample) => void): () => void
  /** Open Monitoring in its own window that can be moved outside the main one,
   * or bring it forward if it's already open. */
  popOutMonitor(position?: { x: number; y: number }): Promise<void>
  /** Bring the detached Monitoring window forward. Resolves false when it isn't
   * open, so the caller can show the in-app overlay instead. */
  focusMonitorWindow(): Promise<boolean>
}
