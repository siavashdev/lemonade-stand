import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type {
  CatalogEntry,
  CatalogOption,
  McpServerConfig,
  OptionValues,
  PermissionMode,
  Pitcher
} from '@shared/types'
import { isPermissionMode } from '@shared/session-protocol'
import { isServerType, type ServerType } from '@shared/servers'
import { DEFAULT_SYSTEM_PROMPT } from './agent/prompt'
import { hasJsonFile, isJsonObject, readSavedJson, writeSavedJson } from './json-file'

// Minimal .env loader, avoids a dependency. Parses KEY=VALUE lines, ignores
// comments/blank lines, and does not override variables already in the real
// environment (so OS-level env wins, matching Lemonade's own key handling).
function loadDotEnv(cwd: string): void {
  try {
    const raw = readFileSync(resolve(cwd, '.env'), 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq === -1) continue
      const key = trimmed.slice(0, eq).trim()
      const value = trimmed.slice(eq + 1).trim()
      if (key && process.env[key] === undefined) process.env[key] = value
    }
  } catch {
    // No .env file is fine; fall back to real env + defaults.
  }
}

// Clamp a possibly-bad numeric env value into the 0..1 range, falling back to a
// default when it isn't a finite number.
function clampFraction(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}

// A possibly-bad numeric env value that must not be negative, with a fallback. A
// value that is not set (or blank) takes the fallback too.
function nonNegative(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback
}

// A numeric env var, or undefined when it is unset, blank or not a number (a blank
// line must not read as 0, which several settings use to mean "off").
function envNumber(name: string): number | undefined {
  const raw = process.env[name]?.trim()
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

export interface AppConfig {
  lemonadeBaseUrl: string
  lemonadeApiKey: string
  /** Kind of server at that address; 'auto' works it out. */
  serverType: ServerType
  /** Context size the user gave for a server that doesn't report one. */
  manualContextSize?: number
  /** Chat model last used with servers other than Lemonade. */
  serverModels?: AppSettings['serverModels']
  model: string
  maxSteps: number
  /**
   * Effective context window (tokens) to budget against. When unset, the app
   * asks the server for the model's `max_context_window`. Set this to match the
   * context the server was actually launched with when that runtime limit is
   * smaller than the model's advertised maximum.
   */
  contextSize?: number
  /** Tokens reserved for the model's reply when checking the prompt budget. */
  completionReserve: number
  /** Hard cap on the reply length (max_completion_tokens) sent to the server,
   * bounding runaway reasoning/output. 0 disables the cap (server default). */
  maxCompletionTokens: number
  /** Let reasoning models think before answering (default true). When false the
   * chat template is asked to skip the thinking phase, for faster, cheaper
   * replies on simple tasks. */
  enableThinking: boolean
  /** System prompt that primes the model to actually call tools. */
  systemPrompt: string
  /** Prompt the user before every MCP tool call (default true). */
  requireApproval: boolean
  permissionModeLock: PermissionMode | null
  keepInTray: boolean
  quickAsk: boolean
  /** Fraction (0-1) of the usable context budget at which older messages are
   * auto-summarized to reclaim room. 0 disables auto-compaction. */
  compactThreshold: number
  /** Seconds a model request may stay silent before it is abandoned and retried;
   * 0 turns the watchdog off. */
  stallTimeoutSeconds: number
  /** Seconds one tool call may take before it is given up on; 0 waits as long as
   * the server does. */
  toolTimeoutSeconds: number
  /** Largest tool result (characters) kept whole in the conversation. Unset picks a
   * size from the context window; 0 keeps results whole. */
  toolResultMaxChars?: number
  tts: {
    enabled: boolean
    model: string
    voice: string
    format: string
  }
  /** Speech-to-text (microphone dictation). `model` is the preferred
   * transcription model; when it isn't served, the first available one is used. */
  stt: {
    model: string
  }
  /** Verbose diagnostic logging, enabled with LOG_LEVEL=debug. */
  debug: boolean
  servers: McpServerConfig[]
}

export function loadConfig(cwd: string = process.cwd()): AppConfig {
  loadDotEnv(cwd)

  // Base defaults live in the committed config/servers.json; a developer's
  // personal edits layer over them from the gitignored config/servers.local.json
  // (see readServers). Only enabled servers are launched.
  const servers = readServers(cwd).filter((s) => s.enabled)

  // Values the user sets in the app's UI (model, server connection) are
  // remembered across restarts in settings.json. A UI choice is explicit, so it
  // takes priority over the matching env var, which acts only as the *initial*
  // default before the user has ever chosen one. Precedence for each:
  // saved choice, then env default, then the built-in default.
  const saved = readSettings(cwd)
  const toolResultMaxChars = envNumber('AGENT_TOOL_RESULT_MAX_CHARS')
  if (saved.permissionModeLock != null && !isPermissionMode(saved.permissionModeLock)) {
    console.warn('[config] ignoring an invalid permission mode lock')
  }

  return {
    // 13305 is Lemonade Server's default port (its OpenAI-compatible routes live
    // under /api/v1). Configurable in-app via the server-status menu, or by env.
    lemonadeBaseUrl:
      saved.baseUrl ?? process.env.LEMONADE_BASE_URL ?? 'http://localhost:13305/api/v1',
    lemonadeApiKey: saved.apiKey ?? process.env.LEMONADE_API_KEY ?? '',
    serverType: isServerType(saved.serverType)
      ? saved.serverType
      : isServerType(process.env.LEMONADE_SERVER_TYPE)
        ? process.env.LEMONADE_SERVER_TYPE
        : 'auto',
    manualContextSize: saved.manualContextSize,
    serverModels: saved.serverModels,
    keepInTray: saved.keepInTray === true,
    quickAsk: saved.quickAsk === true,
    model: saved.model ?? process.env.LEMONADE_MODEL ?? 'Qwen3-1.7B-GGUF',
    // A value saved in settings.json wins so packaged users can tune it without
    // touching env; the env var is only the initial default before that.
    maxSteps: saved.maxSteps ?? Number(process.env.AGENT_MAX_STEPS ?? '20'),
    // The user's last in-app choice wins and survives restarts; the env var is
    // only the initial default before they've ever changed it in the UI.
    contextSize:
      saved.contextSize ??
      (process.env.LEMONADE_CONTEXT_SIZE ? Number(process.env.LEMONADE_CONTEXT_SIZE) : undefined),
    completionReserve: Number(process.env.LEMONADE_COMPLETION_RESERVE ?? '512'),
    // A saved UI choice wins so packaged users can tune the reply cap without
    // env vars; the env var is only the initial default before they change it.
    maxCompletionTokens:
      saved.maxCompletionTokens ??
      Number(process.env.LEMONADE_MAX_COMPLETION_TOKENS ?? '8192'),
    enableThinking:
      saved.enableThinking ?? (process.env.LEMONADE_ENABLE_THINKING ?? 'true') !== 'false',
    systemPrompt: process.env.AGENT_SYSTEM_PROMPT ?? DEFAULT_SYSTEM_PROMPT,
    requireApproval: (process.env.AGENT_REQUIRE_APPROVAL ?? 'true') !== 'false',
    permissionModeLock: isPermissionMode(saved.permissionModeLock) ? saved.permissionModeLock : null,
    compactThreshold: clampFraction(
      Number(process.env.AGENT_COMPACT_THRESHOLD ?? '0.85'),
      0.85
    ),
    stallTimeoutSeconds: nonNegative(saved.stallTimeoutSeconds ?? envNumber('AGENT_STALL_TIMEOUT_SECONDS'), 180),
    toolTimeoutSeconds: nonNegative(saved.toolTimeoutSeconds ?? envNumber('AGENT_TOOL_TIMEOUT_SECONDS'), 120),
    // Unset, blank or invalid sizes the cap from the context window; 0 turns it off.
    toolResultMaxChars:
      toolResultMaxChars !== undefined && toolResultMaxChars >= 0 ? toolResultMaxChars : undefined,
    tts: {
      enabled: saved.speak ?? (process.env.LEMONADE_TTS_ENABLED ?? 'false') === 'true',
      model: process.env.LEMONADE_TTS_MODEL ?? 'kokoro-v1',
      voice: process.env.LEMONADE_TTS_VOICE ?? 'af_sky',
      format: process.env.LEMONADE_TTS_FORMAT ?? 'mp3'
    },
    stt: {
      model: process.env.LEMONADE_STT_MODEL ?? 'whisper-base'
    },
    debug:
      (saved.logLevel ?? process.env.LOG_LEVEL ?? 'info').toLowerCase() === 'debug',
    servers
  }
}

const SERVERS_FILE = 'config/servers.json'
// Optional, gitignored per-developer override merged over SERVERS_FILE. Keeps
// local server tweaks out of the tracked defaults (and out of `git status`).
const SERVERS_LOCAL_FILE = 'config/servers.local.json'
const CATALOG_FILE = 'config/catalog.json'
const PHRASES_FILE = 'config/phrases.json'
const SETTINGS_FILE = 'config/settings.json'
// A developer's personal UI state (model, connection, context size, …) layers
// over the committed settings.json from this gitignored file, so a dev checkout
// never dirties the tracked default with machine-specific choices , exactly the
// way servers.local.json overrides servers.json.
const SETTINGS_LOCAL_FILE = 'config/settings.local.json'
const PITCHERS_FILE = 'config/pitchers.json'
// Optional, gitignored per-developer override merged over PITCHERS_FILE, keyed
// by pitcher id, so local scheduled-task edits stay out of the tracked defaults
// (and out of `git status`), exactly like servers.local.json.
const PITCHERS_LOCAL_FILE = 'config/pitchers.local.json'

/** User-chosen state that must survive restarts (e.g. the active chat model). */
export interface AppSettings {
  permissionModeLock?: PermissionMode | null
  keepInTray?: boolean
  quickAsk?: boolean
  globalInstructions?: string
  projectInstructions?: Record<string, string>
  /** The model the user last loaded as the agent's chat model, if any. */
  model?: string
  /** Base URL of the model server the user configured in-app, if any.
   * Includes the OpenAI-compatible prefix, e.g. `http://localhost:13305/api/v1`. */
  baseUrl?: string
  /** API key the user configured in-app, if the server requires one. */
  apiKey?: string
  /** Server type picked in the connection editor. */
  serverType?: ServerType
  /** Context size typed in for a server that doesn't report one. */
  manualContextSize?: number
  /** Like `model` (Lemonade's), for the other kinds of server. */
  serverModels?: Partial<Record<'ollama' | 'openai', string>>
  /** Whether spoken replies (TTS) were last left on or off by the user. */
  speak?: boolean
  /** Diagnostic log level. Set to "debug" to mirror all logs to a file
   * (config/settings.json). Takes precedence over the LOG_LEVEL env var. */
  logLevel?: string
  /** Runtime context window (tokens) the user last picked in the UI. Restored
   * on the next launch so the choice survives restarts. */
  contextSize?: number
  /** Max tool-calling iterations per user turn before the loop stops. Lets a
   * packaged user tune the safety rail from settings.json without env vars. */
  maxSteps?: number
  stallTimeoutSeconds?: number
  toolTimeoutSeconds?: number
  /** Hard cap on reply length (max_completion_tokens) the user last picked in
   * the UI. Bounds runaway reasoning/output; 0 disables the cap. Restored on
   * the next launch so the choice survives restarts. */
  maxCompletionTokens?: number
  /** Whether the user left model thinking on (default) or off in the menu. */
  enableThinking?: boolean
  /** Ids of recipes the user switched off. Kept here (not in the recipe's own
   * SKILL.md) so recipe files stay portable. */
  disabledRecipes?: string[]
}

/** Read one settings file's JSON object; null when the file is absent/malformed. */
function readSettingsFile(cwd: string, file: string): AppSettings | null {
  const path = resolve(cwd, file)
  const saved = readSavedJson(path, isJsonObject)
  if (saved.status === 'recovered') {
    console.warn(`[config] using the settings backup for ${path} (${saved.reason})`)
    // An older copy could re-enable a permission override the user turned off.
    return { ...saved.value, permissionModeLock: null }
  } else if (saved.status === 'unreadable') {
    console.error(`[config] cannot read ${path} (${saved.reason}); using other settings or defaults`)
  }
  return saved.status === 'ok' ? saved.value : null
}

/** Read persisted UI/app settings, with the gitignored local override
 * (config/settings.local.json) layered over the committed defaults. A
 * developer's personal choices live only in the local file, so the tracked
 * config/settings.json never picks up machine-specific churn. */
export function readSettings(cwd: string): AppSettings {
  const base = readSettingsFile(cwd, SETTINGS_FILE) ?? {}
  const local = readSettingsFile(cwd, SETTINGS_LOCAL_FILE)
  return local ? { ...base, ...local } : base
}

/** Persist app settings, preserving any sibling keys already on disk. Writes to
 * the gitignored local override when it exists (a dev checkout), so UI edits
 * don't dirty the tracked config/settings.json; otherwise writes the base file
 * (e.g. the seeded per-user copy in a packaged build). */
export function writeSettings(cwd: string, settings: AppSettings): void {
  const target = hasJsonFile(resolve(cwd, SETTINGS_LOCAL_FILE))
    ? SETTINGS_LOCAL_FILE
    : SETTINGS_FILE
  const path = resolve(cwd, target)
  const saved = readSavedJson(path, isJsonObject)
  const existing = saved.status === 'ok' || saved.status === 'recovered' ? saved.value : {}
  writeSavedJson(path, {
    ...existing,
    ...(saved.status === 'recovered' ? { permissionModeLock: null } : {}),
    ...settings
  }, saved)
}

// Fallback used when config/phrases.json is missing or malformed, so the
// "agent is working" indicator always has something to say.
const DEFAULT_PHRASES = ['Thinking it through', 'Planning the next step']

// SHA-256 of the phrase list shipped up to v1.0. Packaged builds copy
// phrases.json once, so an upgrade still holds it unless the user edited it.
const RETIRED_PHRASES_HASH = '608a479c687e61ab8e99acb4a6dbfae6818b4ea1e9e50259bb4ec02b0c5fa12a'

function readPhrases(cwd: string): string[] {
  try {
    const raw = readFileSync(resolve(cwd, PHRASES_FILE), 'utf8')
    const parsed = JSON.parse(raw) as {
      'chat.agent.thinking.phrases'?: { phrases?: string[] }
    }
    const phrases = parsed['chat.agent.thinking.phrases']?.phrases
    return Array.isArray(phrases) && phrases.length > 0 ? phrases : DEFAULT_PHRASES
  } catch {
    return DEFAULT_PHRASES
  }
}

/** "Agent is working" phrases shown while a turn is in flight. Reads the VS
 * Code-style `chat.agent.thinking.phrases` block from phrases.json, using the
 * bundled list instead of an unedited copy of the retired one. */
export function loadThinkingPhrases(cwd: string, bundled = cwd): string[] {
  const phrases = readPhrases(cwd)
  const hash = createHash('sha256').update(JSON.stringify(phrases)).digest('hex')
  return hash === RETIRED_PHRASES_HASH ? readPhrases(bundled) : phrases
}

/** Read one server-config file's `servers` array; null when the file is absent. */
function readServersFile(cwd: string, file: string): McpServerConfig[] | null {
  try {
    const raw = readFileSync(resolve(cwd, file), 'utf8')
    const parsed = JSON.parse(raw) as { servers?: McpServerConfig[] }
    return parsed.servers ?? []
  } catch {
    return null
  }
}

/** Layer a local override list over the base list, keyed by server id: a local
 * entry replaces the same-id base entry in place; brand-new ids are appended. */
function mergeServers(
  base: McpServerConfig[],
  local: McpServerConfig[]
): McpServerConfig[] {
  const byId = new Map(base.map((s) => [s.id, s]))
  const order = base.map((s) => s.id)
  for (const s of local) {
    if (!byId.has(s.id)) order.push(s.id)
    byId.set(s.id, s)
  }
  return order.map((id) => byId.get(id) as McpServerConfig)
}

/** Read every configured server (enabled and disabled), with the gitignored
 * local override (config/servers.local.json) merged over the committed defaults.
 * A developer's personal server edits live only in the local file, so the tracked
 * config/servers.json never picks up local churn. */
export function readServers(cwd: string): McpServerConfig[] {
  const base = readServersFile(cwd, SERVERS_FILE) ?? []
  const local = readServersFile(cwd, SERVERS_LOCAL_FILE)
  return local ? mergeServers(base, local) : base
}

/** Persist the server list, preserving any sibling keys (e.g. the schema-note).
 * Writes to the gitignored local override when it exists, so UI edits in a dev
 * checkout don't dirty the tracked config/servers.json. */
export function writeServers(cwd: string, servers: McpServerConfig[]): void {
  const target = existsSync(resolve(cwd, SERVERS_LOCAL_FILE))
    ? SERVERS_LOCAL_FILE
    : SERVERS_FILE
  const path = resolve(cwd, target)
  let existing: Record<string, unknown> = {}
  try {
    existing = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    // Fresh file is fine.
  }
  writeFileSync(path, JSON.stringify({ ...existing, servers }, null, 2) + '\n', 'utf8')
}

/** Read one pitcher-config file's `pitchers` array; null when the file is absent. */
function readPitchersFile(cwd: string, file: string): Pitcher[] | null {
  try {
    const raw = readFileSync(resolve(cwd, file), 'utf8')
    const parsed = JSON.parse(raw) as { pitchers?: Pitcher[] }
    return parsed.pitchers ?? []
  } catch {
    return null
  }
}

/** Layer a local override list over the base list, keyed by pitcher id: a local
 * entry replaces the same-id base entry in place; brand-new ids are appended. */
function mergePitchers(base: Pitcher[], local: Pitcher[]): Pitcher[] {
  const byId = new Map(base.map((p) => [p.id, p]))
  const order = base.map((p) => p.id)
  for (const p of local) {
    if (!byId.has(p.id)) order.push(p.id)
    byId.set(p.id, p)
  }
  return order.map((id) => byId.get(id) as Pitcher)
}

/** Read every configured Pitcher (scheduled task), with the gitignored local
 * override (config/pitchers.local.json) merged over the committed defaults. A
 * developer's personal pitcher edits live only in the local file, so the tracked
 * config/pitchers.json never picks up local churn. */
export function readPitchers(cwd: string): Pitcher[] {
  const base = readPitchersFile(cwd, PITCHERS_FILE) ?? []
  const local = readPitchersFile(cwd, PITCHERS_LOCAL_FILE)
  return local ? mergePitchers(base, local) : base
}

/** Persist the Pitcher list, preserving any sibling keys (e.g. the note). Writes
 * to the gitignored local override when it exists, so UI edits in a dev checkout
 * don't dirty the tracked config/pitchers.json. */
export function writePitchers(cwd: string, pitchers: Pitcher[]): void {
  const target = existsSync(resolve(cwd, PITCHERS_LOCAL_FILE))
    ? PITCHERS_LOCAL_FILE
    : PITCHERS_FILE
  const path = resolve(cwd, target)
  let existing: Record<string, unknown> = {}
  try {
    existing = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    // Fresh file is fine.
  }
  writeFileSync(path, JSON.stringify({ ...existing, pitchers }, null, 2) + '\n', 'utf8')
}

// Seed content for the gitignored local override files. Each starts empty so it
// contributes no overrides (the committed defaults still show), but its mere
// existence redirects the app's writes here. The `$schema-note` documents the
// file for a developer who spots it after a fresh clone.
const LOCAL_OVERRIDE_SEEDS: Record<string, Record<string, unknown>> = {
  [SERVERS_LOCAL_FILE]: {
    '$schema-note':
      'LOCAL, gitignored per-developer override. Entries here are merged over config/servers.json by server id (same id replaces the committed default; new ids are appended). The app writes your personal server edits here so the tracked config/servers.json stays clean.',
    servers: []
  },
  [SETTINGS_LOCAL_FILE]: {
    '$schema-note':
      'LOCAL, gitignored per-developer override merged over config/settings.json. The app writes your personal UI state (model, connection, context size, …) here so the tracked config/settings.json stays clean.'
  },
  [PITCHERS_LOCAL_FILE]: {
    '$schema-note':
      'LOCAL, gitignored per-developer override. Entries here are merged over config/pitchers.json by pitcher id (same id replaces the committed default; new ids are appended). The app writes your personal scheduled-task edits here so the tracked config/pitchers.json stays clean.',
    pitchers: []
  }
}

/** Seed the gitignored local override files (servers/settings/pitchers) if they
 * don't exist yet. Call this only in a dev checkout (`!app.isPackaged`): it makes
 * the app write UI edits to the `*.local.json` overrides instead of dirtying the
 * committed defaults, and — because the seeded files are visible and self-
 * documenting — a developer cloning the repo discovers the mechanism on first
 * run. Packaged builds skip this: they seed a writable per-user copy elsewhere. */
export function seedLocalOverrides(cwd: string): void {
  for (const [file, seed] of Object.entries(LOCAL_OVERRIDE_SEEDS)) {
    const path = resolve(cwd, file)
    if (file === SETTINGS_LOCAL_FILE ? hasJsonFile(path) : existsSync(path)) continue
    try {
      if (file === SETTINGS_LOCAL_FILE) writeSavedJson(path, seed, { status: 'missing' })
      else writeFileSync(path, JSON.stringify(seed, null, 2) + '\n', 'utf8')
    } catch (err) {
      console.warn(`[config] could not seed ${path}:`, err)
    }
  }
}

/** Read one catalogue file's `entries` array; empty when absent/malformed. */
function readCatalogFile(cwd: string): CatalogEntry[] {
  try {
    const raw = readFileSync(resolve(cwd, CATALOG_FILE), 'utf8')
    const parsed = JSON.parse(raw) as { entries?: CatalogEntry[] }
    return parsed.entries ?? []
  } catch {
    return []
  }
}

/** Merge the bundled catalogue over a user's copy by entry id. The bundled
 * (built-in) entries are authoritative and replace their same-id counterparts,
 * so a shipped correction (e.g. a fixed homepage link) reaches users whose
 * per-user catalogue was seeded by an older build and is never re-copied. Any
 * user-added entries — ids not present in the bundle — are preserved and kept
 * after the built-ins in their original order. */
function mergeCatalog(bundled: CatalogEntry[], user: CatalogEntry[]): CatalogEntry[] {
  const bundledIds = new Set(bundled.map((e) => e.id))
  const extras = user.filter((e) => !bundledIds.has(e.id))
  return [...bundled, ...extras]
}

/** The Market catalogue of installable tools/skills. Built-in entries always
 * come from the bundled defaults so shipped corrections reach existing users,
 * whose writable per-user copy is seeded once and never re-copied on upgrade;
 * their own added entries are merged back in by id. Pass the read-only bundled
 * config dir as `bundledCwd` when it differs from the writable `cwd` (a packaged
 * build). In a dev checkout the two are the same tree, so this just reads the
 * single tracked file. */
export function loadCatalog(cwd: string, bundledCwd: string = cwd): CatalogEntry[] {
  const user = readCatalogFile(cwd)
  // Same tree (dev checkout, or seeding fell back to the bundle): no merge.
  if (resolve(bundledCwd, CATALOG_FILE) === resolve(cwd, CATALOG_FILE)) return user
  const bundled = readCatalogFile(bundledCwd)
  // If the bundle can't be read, fall back to whatever the user has on disk.
  return bundled.length > 0 ? mergeCatalog(bundled, user) : user
}

/** Build a concrete server config from a catalogue entry, substituting the
 * chosen filesystem path into any `{{path}}` placeholders and applying the
 * entry's options (the defaults for any not supplied). */
export function serverFromCatalog(
  entry: CatalogEntry,
  path?: string,
  options?: OptionValues
): McpServerConfig {
  if (entry.transport === 'http') {
    return {
      id: entry.id,
      transport: 'http',
      url: entry.url ?? '',
      headers: entry.headers,
      enabled: true
    }
  }
  const fill = (s: string): string => (path ? s.replace('{{path}}', path) : s)
  const server: McpServerConfig = {
    id: entry.id,
    transport: 'stdio',
    command: entry.command ?? '',
    args: (entry.args ?? []).map(fill),
    env: entry.env,
    enabled: true
  }
  return entry.options?.length ? withServerOptions(entry, server, options ?? {}) : server
}

/** Args a given option value contributes to a server's launcher args. */
function optionArgs(option: CatalogOption, value: string | boolean | undefined): string[] {
  if (option.type === 'toggle') return value === true ? (option.args ?? []) : []
  return option.choices?.find((c) => c.value === value)?.args ?? []
}

/** Every arg sequence an option can contribute, used to strip it back out. */
function allOptionArgs(option: CatalogOption): string[][] {
  const sets = option.type === 'toggle' ? [option.args ?? []] : (option.choices ?? []).map((c) => c.args)
  return sets.filter((a) => a.length > 0)
}

/** Index of `needle` as a contiguous run inside `haystack`, or -1. */
function indexOfRun(haystack: string[], needle: string[]): number {
  if (needle.length === 0) return -1
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    if (needle.every((a, j) => haystack[i + j] === a)) return i
  }
  return -1
}

/** An option's initial value, honouring any per-platform override. */
function defaultOptionValue(option: CatalogOption, platform: string): string | boolean {
  return option.defaultByPlatform?.[platform] ?? option.default
}

/** The default value of every option on `entry` for the given platform. */
export function defaultOptions(
  entry: CatalogEntry,
  platform: string = process.platform
): OptionValues {
  const values: OptionValues = {}
  for (const option of entry.options ?? []) values[option.id] = defaultOptionValue(option, platform)
  return values
}

/** The option values a configured server is using, recovered by matching each
 * option's args against the stored args. Options whose args aren't present fall
 * back to their default. Undefined when the entry has no options. */
export function optionsForServer(
  entry: CatalogEntry,
  server: McpServerConfig,
  platform: string = process.platform
): OptionValues | undefined {
  if (!entry.options?.length || server.transport !== 'stdio') return undefined
  const args = server.args ?? []
  const values = defaultOptions(entry, platform)
  for (const option of entry.options) {
    if (option.type === 'toggle') {
      values[option.id] = indexOfRun(args, option.args ?? []) >= 0
    } else {
      const match = (option.choices ?? []).find((c) => indexOfRun(args, c.args) >= 0)
      if (match) values[option.id] = match.value
    }
  }
  return values
}

/** Return a copy of `server` whose option args are replaced by those for
 * `values` (defaults fill any option not supplied). Other args are untouched. */
export function withServerOptions(
  entry: CatalogEntry,
  server: McpServerConfig,
  values: OptionValues,
  platform: string = process.platform
): McpServerConfig {
  if (server.transport !== 'stdio' || !entry.options?.length) return server
  const args = (server.args ?? []).slice()
  for (const option of entry.options) {
    for (const run of allOptionArgs(option)) {
      for (let at = indexOfRun(args, run); at >= 0; at = indexOfRun(args, run)) {
        args.splice(at, run.length)
      }
    }
  }
  for (const option of entry.options) {
    args.push(...optionArgs(option, values[option.id] ?? defaultOptionValue(option, platform)))
  }
  return { ...server, args }
}

const PATH_PLACEHOLDER = '{{path}}'

/** Index of the catalog arg that carries the `{{path}}` placeholder, or -1. */
function pathArgIndex(entry: CatalogEntry): number {
  return (entry.args ?? []).findIndex((a) => a.includes(PATH_PLACEHOLDER))
}

/** Index in a stored server's `args` that holds the path for `entry`'s
 * `{{path}}` slot, or -1 when the entry has no such slot. The slot is located
 * from the template arg just before the placeholder (e.g. `--db-path`), not by
 * absolute position, so a server saved before its catalog entry gained launcher
 * flags up front (`uvx --with mcp<2 ...`) still resolves to the right arg. */
function pathSlot(entry: CatalogEntry, args: string[]): number {
  const at = pathArgIndex(entry)
  if (at > 0) {
    const anchor = args.indexOf((entry.args ?? [])[at - 1])
    if (anchor >= 0) return anchor + 1
  }
  return at
}

/** Recover the filesystem path a configured path-based server is using, by
 * matching the catalog template's `{{path}}` slot against the stored args. */
export function pathForServer(entry: CatalogEntry, server: McpServerConfig): string | undefined {
  if (server.transport !== 'stdio' || entry.transport !== 'stdio') return undefined
  const idx = pathSlot(entry, server.args ?? [])
  if (idx < 0) return undefined
  return server.args?.[idx]
}

/** Return a copy of `server` with its `{{path}}` arg replaced by `path`. */
export function withServerPath(
  entry: CatalogEntry,
  server: McpServerConfig,
  path: string
): McpServerConfig {
  if (server.transport !== 'stdio') return server
  const templateIdx = pathArgIndex(entry)
  const args = (server.args ?? []).slice()
  if (templateIdx >= 0) {
    args[pathSlot(entry, args)] = (entry.args ?? [])[templateIdx].replace(PATH_PLACEHOLDER, path)
  }
  return { ...server, args }
}

/** Give each server the catalog's read-only list for it. The launcher arguments
 * have to match too, so another server reusing the id is not trusted by it. */
export function withReadOnlyTools(
  catalog: CatalogEntry[],
  servers: McpServerConfig[]
): McpServerConfig[] {
  return servers.map((server) => {
    if (server.transport !== 'stdio') return server
    const entry = catalog.find((c) => c.id === server.id && c.command === server.command)
    const launches = entry?.args?.every(
      (a) => a.includes(PATH_PLACEHOLDER) || server.args?.includes(a)
    )
    return entry?.readOnlyTools && launches
      ? { ...server, readOnlyTools: entry.readOnlyTools }
      : server
  })
}
