import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'
import type { AgentTool, McpServerConfig } from '@shared/types'
import {
  DOCUMENTS_COMMAND,
  META_KEY,
  PRELOAD_TOOLS,
  UNDO_TOOL,
  WRITE_TOOLS,
  type ChatContext,
  type DocumentsRequestMeta,
  type DocumentsResultMeta,
  type OfficeKind
} from '../documents/protocol'

const SEP = '__'

// Longest one tool call may take, unless the config says otherwise. The MCP SDK's
// own default (60 s) is too short for a slow page, and it cannot be turned off.
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000

// The longest delay a timer accepts (anything larger fires at once). It stands in for
// "no timeout", which the SDK has no way to switch off.
const NO_TOOL_TIMEOUT_MS = 2_147_483_647

// A transient HTTP MCP connection can fail right at app startup for reasons that
// clear themselves a moment later: in a packaged build the network stack may not
// be fully ready the instant `app.whenReady()` fires, and a Lemonade server
// launched alongside the app is often still warming up its `/mcp` gateway. The
// first attempt is sticky , the Pantry only refetches server state on user action
// , so a one-off failure looked permanent and forced users to disable/re-enable
// the entry to recover. Retry HTTP connects a few times with a short linear
// backoff so a transient failure self-heals. Definitive rejections (e.g. a 401
// from a key-protected gateway) carry an HTTP status and are NOT retried.
const HTTP_CONNECT_ATTEMPTS = 4
const HTTP_CONNECT_BACKOFF_MS = 400

// The filesystem tools that read or write a file's contents.
const OFFICE_UNREADABLE = new Set(['read_file', 'read_text_file', 'read_media_file', 'read_multiple_files', 'write_file', 'edit_file'])

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// True when an error is a network-level failure (no HTTP response was received)
// rather than a definitive server rejection. Only these are worth retrying: a
// 4xx/5xx status means the server answered and retrying won't change the outcome.
function isTransientNetworkError(err: unknown): boolean {
  // The SDK surfaces HTTP status rejections with a numeric `code`; treat any such
  // structured HTTP error as definitive (don't retry).
  const code = (err as { code?: unknown })?.code
  if (typeof code === 'number') return false
  const msg = err instanceof Error ? `${err.message} ${String(err.cause ?? '')}` : String(err)
  return /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(
    msg
  )
}

/** An image block produced by an MCP tool, base64-encoded (no `data:` prefix). */
export interface McpToolImage {
  data: string
  mimeType: string
}

/** The outcome of an MCP tool call: text for the model plus any image blocks
 * the tool emitted, kept separate so binary bytes don't flood the context. */
export interface McpToolResult {
  text: string
  images: McpToolImage[]
  fileChange?: { path: string; diff: string; undoToken?: string; warning?: string }
  /** What the Documents server said about a write. */
  documents?: DocumentsResultMeta
}

export interface FileMutationPreview {
  id: string
  path: string
  diff: string
  warning?: string
  /** The change could not be prepared; running the call reports why, and changes nothing. */
  error?: string
}

export class FilePreviewError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(`Could not prepare the file change; nothing was written. ${detail}`, { cause })
  }
}

interface DocumentPreview {
  qualifiedName: string
  args: string
  context?: ChatContext
  stagedId?: string
  error?: string
}

interface FileSnapshot {
  serverId: string
  qualifiedName: string
  path: string
  before: string | null
  args: Record<string, unknown>
  diff: string
}

interface UndoRecord {
  serverId: string
  path: string
  before: string | null
  after: string
}

function textDiff(path: string, before: string, after: string): string {
  if (before === after) return `--- ${path}\n+++ ${path}\n(no changes)`
  const oldLines = before.split('\n')
  const newLines = after.split('\n')
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }
  const contextBefore = oldLines.slice(Math.max(0, prefix - 3), prefix)
  const removed = oldLines.slice(prefix, oldLines.length - suffix)
  const added = newLines.slice(prefix, newLines.length - suffix)
  const contextAfter = suffix > 0 ? newLines.slice(newLines.length - suffix, newLines.length - suffix + 3) : []
  const oldStart = Math.max(1, prefix - contextBefore.length + 1)
  const newStart = oldStart
  const oldCount = contextBefore.length + removed.length + Math.min(3, suffix)
  const newCount = contextBefore.length + added.length + Math.min(3, suffix)
  const lines = [
    `--- ${path}`,
    `+++ ${path}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...contextBefore.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...contextAfter.map((line) => ` ${line}`)
  ]
  const full = lines.join('\n')
  return full.length > 20_000 ? `${full.slice(0, 20_000)}\n… diff preview truncated` : full
}

const nodeRequire = createRequire(import.meta.url)
const HERE = fileURLToPath(new URL('.', import.meta.url))

// `npx`-style launchers we transparently reroute through Electron's own Node so
// end users need not install Node/npm themselves.
const NODE_LAUNCHERS = new Set(['npx', 'npx.cmd', 'npx.exe'])

// OpenAI tool names must match ^[a-zA-Z0-9_-]{1,64}$; sanitize any exotic
// server/tool identifiers so the model can address them.
function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}

// Drop `undefined` values from a process env so it satisfies the stdio
// transport's Record<string, string> shape while preserving PATH and friends.
function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

// Directories prepended to a stdio server's PATH so its launcher (uvx/uv) and
// sibling tools resolve even when the app's own PATH is stale (e.g. uv was
// installed after the app started) or the user never installed uv at all , in
// packaged builds we ship uv under resources/bin (-> <resources>/bin).
let cachedBinDirs: string[] | null = null
function bundledBinDirs(): string[] {
  if (cachedBinDirs) return cachedBinDirs
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, 'bin') : '',
    join(process.cwd(), 'resources', 'bin'),
    join(HERE, '..', '..', 'resources', 'bin'),
    // Where the official uv installer drops uv/uvx for the current user.
    join(homedir(), '.local', 'bin')
  ]
  cachedBinDirs = candidates.filter((d) => d && existsSync(d))
  return cachedBinDirs
}

function withBundledPath(env: Record<string, string>): Record<string, string> {
  // Collapse every case-variant of PATH (Windows exposes `Path`) into a single
  // canonical uppercase `PATH`. The MCP SDK's getDefaultEnvironment() injects an
  // uppercase `PATH` (with the un-augmented value) and merges it BEFORE our env;
  // if we left a differently-cased `Path` key around, the spawned process would
  // carry BOTH keys and cross-spawn could resolve the launcher against the stale
  // one — producing `spawn uvx ENOENT` even though our bin dir was on `Path`.
  let current = ''
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'path') {
      if (!current) current = env[k]
      delete env[k]
    }
  }
  const dirs = bundledBinDirs()
  env.PATH = [...dirs, current].filter(Boolean).join(delimiter)
  return env
}

// Strip a version suffix from an npm spec: '@scope/pkg@1.2.3' -> '@scope/pkg'.
function packageName(spec: string): string {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0)
  return at === -1 ? spec : spec.slice(0, at)
}

// Resolve an `npx -y <pkg> ...args` invocation to the package's bin entry so it
// can be run directly by Node, skipping npx and its download. Returns null when
// the package isn't bundled as a dependency, so the caller falls back to npx.
function resolveNodePackage(args: string[]): { entry: string; rest: string[] } | null {
  const rest = [...args]
  const flags = new Set(['-y', '--yes', '-q', '--quiet', '--'])
  while (rest.length && flags.has(rest[0])) rest.shift()
  const spec = rest.shift()
  if (!spec) return null
  const name = packageName(spec)
  try {
    const pkgJsonPath = nodeRequire.resolve(`${name}/package.json`)
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      name?: string
      bin?: string | Record<string, string>
    }
    let binRel: string | undefined
    if (typeof pkg.bin === 'string') binRel = pkg.bin
    else if (pkg.bin) binRel = pkg.bin[name] ?? pkg.bin[pkg.name ?? ''] ?? Object.values(pkg.bin)[0]
    if (!binRel) return null
    return { entry: resolve(dirname(pkgJsonPath), binRel), rest }
  } catch {
    return null
  }
}

// Under ELECTRON_RUN_AS_NODE, Commander-based CLIs (e.g. markdown-to-word)
// detect `process.versions.electron` and, unless `process.defaultApp` is set,
// treat the script path as a user argument ("too many arguments"). Setting it
// makes them parse argv like plain Node. Packages that don't use Commander
// ignore it.
const ELECTRON_NODE_ARGS = ['--import', 'data:text/javascript,process.defaultApp=true']

interface StdioLaunch {
  command: string
  args: string[]
  env: Record<string, string>
}

// The Office engine the Documents server drives. It sits in its own folder under
// resources/bin, so it is not on the PATH other servers get.
function documentsEngine(): string {
  const file = process.platform === 'win32' ? 'officecli.exe' : 'officecli'
  const found = [
    process.resourcesPath ? join(process.resourcesPath, 'bin') : '',
    join(HERE, '..', '..', 'resources', 'bin'),
    join(process.cwd(), 'resources', 'bin')
  ]
    .filter(Boolean)
    .map((dir) => join(dir, 'officecli', file))
    .find((path) => existsSync(path))
  if (!found) throw new Error('The Documents engine is not installed. Run "npm run fetch-officecli", then reconnect.')
  return found
}

// Turn a configured stdio server into the actual command to spawn. These
// transforms make bundled/ambient toolchains unnecessary for end users:
//   • PATH is augmented with our bundled bin dir + uv's install dir, so `uvx`
//     resolves without a system-wide install or a freshly-restarted shell.
//   • `npx <pkg>` launchers are rerouted through Electron's built-in Node
//     (process.execPath + ELECTRON_RUN_AS_NODE) against the bundled package, so
//     Node itself need not be installed.
//   • `lemonade-documents` runs the app's own Documents server the same way.
export function resolveStdioLaunch(server: {
  command: string
  args?: string[]
  env?: Record<string, string>
}): StdioLaunch {
  const env = withBundledPath({ ...cleanEnv(process.env), ...server.env })
  const command = server.command
  const args = server.args ?? []

  if (command === DOCUMENTS_COMMAND) {
    // Built beside this module by electron-vite; the variable points tests elsewhere.
    return {
      command: process.execPath,
      args: [env.LEMONADE_DOCUMENTS_SCRIPT || join(HERE, 'documents.js'), ...args],
      env: { ...env, ELECTRON_RUN_AS_NODE: '1', LEMONADE_OFFICECLI: documentsEngine() }
    }
  }

  if (NODE_LAUNCHERS.has(command.toLowerCase())) {
    const resolved = resolveNodePackage(args)
    if (resolved) {
      return {
        command: process.execPath,
        args: [...ELECTRON_NODE_ARGS, resolved.entry, ...resolved.rest],
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' }
      }
    }
  }
  return { command, args, env }
}

interface Connected {
  id: string
  client: Client
  filesystemRoot?: string
  /** The app's own Documents server, which is told which chat is calling. */
  documents?: boolean
  /** Sanitized-tool-name -> original MCP tool name. */
  toolNames: Map<string, string>
  /** Sanitized names of the tools that change nothing. */
  readOnly: Set<string>
  tools: AgentTool[]
  openaiTools: ChatCompletionTool[]
}

// Owns one MCP client connection per enabled server, aggregates their tools
// into a single flat catalogue, and routes tool calls back to the right
// server. Both stdio (subprocess) and Streamable HTTP transports are handled.
export class McpManager {
  private connected: Connected[] = []
  private opening = new Map<string, Client>()
  // A reload or shutdown invalidates even a sweep that was already awaiting I/O.
  private generation = 0
  private reloading = false
  private closing: Promise<void> = Promise.resolve()
  // Per-server connection outcome, surfaced to the Pantry UI.
  private runtime = new Map<string, { connected: boolean; toolCount: number; error?: string }>()
  private filePreviews = new Map<string, FileSnapshot>()
  private fileUndo = new Map<string, UndoRecord>()
  private documentPreviews = new Map<string, DocumentPreview>()
  private documentUndo = new Map<string, { serverId: string; token: string }>()

  constructor(private readonly onDisconnect?: () => void) {}

  async connectAll(servers: McpServerConfig[]): Promise<void> {
    const closing = this.closeAll()
    const generation = this.generation
    this.reloading = true
    try {
      await closing
      for (const server of servers) {
        if (generation !== this.generation) return
        await this.tryConnect(server, generation, false)
      }
    } finally {
      if (generation === this.generation) this.reloading = false
    }
  }

  private async tryConnect(
    server: McpServerConfig,
    generation: number,
    reconnecting: boolean
  ): Promise<boolean> {
    const client = new Client({ name: 'lemonade-stand', version: '0.1.0' })
    this.opening.set(server.id, client)
    client.onclose = () => this.disconnect(server.id, client, 'Connection closed')

    try {
      if (server.transport === 'stdio') {
        const launch = resolveStdioLaunch(server)
        await client.connect(new StdioClientTransport(launch))
      } else {
        await this.connectHttp(client, server, reconnecting ? 1 : HTTP_CONNECT_ATTEMPTS, generation)
      }

      if (generation !== this.generation) return false
      const { tools } = await client.listTools()
      if (generation !== this.generation) return false
      if (!client.transport) throw new Error('Connection closed while listing tools')

      const connection: Connected = {
        id: server.id, client, toolNames: new Map(), readOnly: new Set(), tools: [], openaiTools: []
      }
      const args = server.transport === 'stdio' ? server.args : undefined
      if (server.transport === 'stdio' && NODE_LAUNCHERS.has(server.command.toLowerCase()) &&
          args?.length === 3 && args[0] === '-y' &&
          args[1] === '@modelcontextprotocol/server-filesystem' && isAbsolute(args[2])) {
        connection.filesystemRoot = args[2]
      }
      connection.documents = server.transport === 'stdio' && server.command === DOCUMENTS_COMMAND
      // The app's own server has tools only the app may call.
      const offered = connection.documents ? tools.filter((tool) => !tool._meta?.['lemonade/internal']) : tools
      for (const tool of offered) {
        const qualified = sanitize(`${server.id}${SEP}${tool.name}`)
        connection.toolNames.set(qualified, tool.name)
        // The server's own label wins; the catalog only speaks for one that sends none.
        const listed = server.transport === 'stdio' ? server.readOnlyTools : undefined
        if (tool.annotations?.readOnlyHint ?? listed?.includes(tool.name)) {
          connection.readOnly.add(qualified)
        }
        connection.tools.push({
          qualifiedName: qualified,
          serverId: server.id,
          toolName: tool.name,
          description: tool.description ?? ''
        })

        connection.openaiTools.push({
          type: 'function',
          function: {
            name: qualified,
            description: tool.description ?? '',
            parameters: tool.inputSchema
          }
        })
      }

      this.connected.push(connection)
      this.runtime.set(server.id, { connected: true, toolCount: offered.length })
      console.log(`[mcp] connected "${server.id}" (${offered.length} tools)`)
      return true
    } catch (err) {
      if (generation !== this.generation) return false
      this.runtime.set(server.id, { connected: false, toolCount: 0, error: String(err) })
      // A still-offline server is already reported in the Pantry; don't log it on every sweep.
      if (!reconnecting) console.error(`[mcp] failed to connect "${server.id}":`, err)
      await this.closeClient(server.id, client)
      return false
    } finally {
      if (this.opening.get(server.id) === client) this.opening.delete(server.id)
    }
  }

  private disconnect(id: string, client: Client, error: string): void {
    const index = this.connected.findIndex((c) => c.id === id && c.client === client)
    if (index === -1) return
    this.connected.splice(index, 1)
    this.runtime.set(id, { connected: false, toolCount: 0, error })
    console.warn(`[mcp] "${id}" disconnected: ${error}`)
    this.onDisconnect?.()
  }

  // Connect a Streamable HTTP MCP server, retrying transient network failures so
  // a not-yet-ready network stack or a still-warming-up gateway (the Lemonade
  // Gateway's common startup race) self-heals instead of stranding the entry in
  // an error state until the user toggles it off and on. A fresh transport is
  // built per attempt since a failed connect leaves the previous one unusable.
  private async connectHttp(
    client: Client,
    server: Extract<McpServerConfig, { transport: 'http' }>,
    attempts: number,
    generation: number
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: server.headers ? { headers: server.headers } : undefined
      })
      try {
        await client.connect(transport)
        return
      } catch (err) {
        if (attempt >= attempts || !isTransientNetworkError(err)) throw err
        console.warn(
          `[mcp] "${server.id}" connect attempt ${attempt}/${attempts} failed, retrying:`,
          err instanceof Error ? err.message : String(err)
        )
        await delay(HTTP_CONNECT_BACKOFF_MS * attempt)
        if (generation !== this.generation) throw err
      }
    }
  }

  /**
   * Attempt to connect any enabled server that isn't currently connected, in a
   * single quick pass (no per-server retry loop, so a background sweep can't
   * stall). This is the counterpart to the app's periodic health probe: a
   * Lemonade Gateway whose server was started *after* the app , or that went
   * away and came back , reconnects on its own instead of staying stuck on
   * "can't reach this server" until the user toggles it off and on. Returns true
   * when any server's connection state changed, so the caller can refresh the UI
   * and the agent's tool list.
   */
  async connectMissing(servers: McpServerConfig[]): Promise<boolean> {
    if (this.reloading) return false
    const generation = this.generation
    let changed = false
    for (const server of servers) {
      if (generation !== this.generation) return false
      if (this.runtime.get(server.id)?.connected || this.opening.has(server.id)) continue
      if (await this.tryConnect(server, generation, true)) changed = true
    }
    return generation === this.generation && changed
  }

  getTools(): AgentTool[] {
    return this.connected.flatMap((c) => c.tools)
  }

  filesystemRootForTool(qualified: string): string | undefined {
    return this.connected.find((connection) => connection.toolNames.has(qualified))?.filesystemRoot
  }

  getOpenAiTools(): ChatCompletionTool[] {
    return this.connected.flatMap((c) => c.openaiTools)
  }

  /** Whether a connected server provides the tool with this qualified name. */
  hasTool(qualifiedName: string): boolean {
    return this.connected.some((c) => c.toolNames.has(qualifiedName))
  }

  /** Whether this tool is known to change nothing. Unlabelled tools are not. */
  isReadOnlyTool(qualifiedName: string): boolean {
    return this.connected.some((c) => c.readOnly.has(qualifiedName))
  }

  /** The JSON Schema of a tool's arguments, or undefined for an unknown tool. */
  getToolSchema(qualifiedName: string): unknown {
    for (const tool of this.getOpenAiTools()) {
      if (tool.type === 'function' && tool.function.name === qualifiedName) {
        return tool.function.parameters
      }
    }
    return undefined
  }

  /** Whether the Documents tools are connected. */
  hasDocuments(): boolean {
    return this.connected.some((c) => c.documents)
  }

  /** The Documents tools to load up front for these kinds of file. */
  documentTools(kinds: OfficeKind[]): ChatCompletionTool[] {
    const wanted = new Set(kinds.flatMap((kind) => PRELOAD_TOOLS[kind]))
    return this.connected.flatMap((c) =>
      c.documents
        ? c.openaiTools.filter((t) => t.type === 'function' && wanted.has(c.toolNames.get(t.function.name) ?? ''))
        : []
    )
  }

  /** Build a bounded diff for a pending filesystem write/edit using the same
   * MCP server that will execute it, so its configured roots remain authoritative.
   * A Documents write is built and checked here, and committed unchanged later. */
  async previewFileMutation(
    qualifiedName: string,
    argsValue: unknown,
    context?: ChatContext
  ): Promise<FileMutationPreview | undefined> {
    if (argsValue === null || typeof argsValue !== 'object' || Array.isArray(argsValue)) return undefined
    const args = argsValue as Record<string, unknown>
    if (this.isDocumentsWrite(qualifiedName)) return this.previewDocument(qualifiedName, args, context)
    const owner = this.connected.find((c) => c.toolNames.has(qualifiedName))
    const refused = owner && this.officeFileRefusal(owner, owner.toolNames.get(qualifiedName)!, args)
    if (refused) return { id: randomUUID(), path: '', diff: '', error: refused }
    const mutation = this.fileMutation(qualifiedName, args)
    if (!mutation) return undefined
    let before: string | null
    let diff: string
    try {
      before = await this.readFile(mutation.serverId, mutation.path)
      if (mutation.toolName === 'write_file') {
        diff = textDiff(mutation.path, before ?? '', args.content as string)
      } else {
        if (before === null) {
          throw new Error(`Cannot preview edit: ${mutation.path} does not exist or is not readable.`)
        }
        if (!this.hasTool(`${mutation.serverId}__edit_file`)) {
          throw new Error(`Cannot preview edit: ${mutation.serverId} has no edit_file tool.`)
        }
        const dryRun = await this.callTool(qualifiedName, { ...args, dryRun: true })
        if (dryRun.text.startsWith('Tool error:')) {
          throw new Error(`Could not preview ${mutation.path}: ${dryRun.text}`)
        }
        diff = dryRun.text
      }
    } catch (err) {
      throw new FilePreviewError(err)
    }

    const id = randomUUID()
    this.filePreviews.set(id, {
      ...mutation,
      qualifiedName,
      before,
      args: { ...args },
      diff
    })
    return {
      id,
      path: mutation.path,
      diff,
      ...(before === null && !this.hasTool(`${mutation.serverId}__delete_file`)
        ? { warning: 'The file can be created, but this server has no delete_file tool, so it cannot be undone.' }
        : {})
    }
  }

  /** Explain known filesystem mutations that do not yet have a safe preview/undo path. */
  fileMutationWarning(qualifiedName: string): string | undefined {
    const toolName = qualifiedName.split(SEP).slice(1).join(SEP)
    if (
      ['append_file', 'move_file', 'copy_file', 'create_directory', 'delete_file', 'delete_directory'].includes(
        toolName
      )
    ) {
      return `This ${toolName} operation has no file diff preview or undo support.`
    }
    return undefined
  }

  discardFilePreview(id: string): void {
    this.filePreviews.delete(id)
    this.documentPreviews.delete(id)
  }

  // The filesystem tools would read a Word or Excel file as noise, and writing text
  // over one breaks it, so while the Documents tools are there the model is sent to them.
  private officeFileRefusal(owner: Connected, toolName: string, args: Record<string, unknown>): string | null {
    if (!owner.filesystemRoot || !this.hasDocuments() || !OFFICE_UNREADABLE.has(toolName)) return null
    const paths = [args.path, ...(Array.isArray(args.paths) ? args.paths : [])]
    const office = paths.find((p): p is string => typeof p === 'string' && /\.(docx|dotx|xlsx)$/i.test(p))
    if (!office) return null
    return `Tool error: ${basename(office)} is an Office file, which the filesystem tools cannot read or write. ` +
      'Use the documents tools: doc_outline or doc_read to look, doc_edit or sheet_edit to change, doc_create or sheet_create to write.'
  }

  private isDocumentsWrite(qualifiedName: string): boolean {
    return this.connected.some(
      (c) => c.documents && WRITE_TOOLS.includes(c.toolNames.get(qualifiedName) ?? '')
    )
  }

  private async previewDocument(
    qualifiedName: string,
    args: Record<string, unknown>,
    context?: ChatContext
  ): Promise<FileMutationPreview> {
    let result: McpToolResult
    try {
      result = await this.callTool(qualifiedName, args, { context, preview: true })
    } catch (err) {
      // A preview saves nothing, so its failure is the model's to handle, not the end of the turn.
      result = { text: `Tool error: ${err instanceof Error ? err.message : String(err)}`, images: [] }
    }
    const meta = result.documents
    const id = randomUUID()
    const error = meta?.stagedId ? undefined : result.text
    this.documentPreviews.set(id, {
      qualifiedName,
      args: JSON.stringify(args),
      context,
      stagedId: meta?.stagedId,
      error
    })
    return {
      id,
      path: meta?.path ?? '',
      diff: meta?.diff ?? '',
      ...(meta?.warning ? { warning: meta.warning } : {}),
      ...(error ? { error } : {})
    }
  }

  /** Restore a file only if no later change has altered the contents. */
  async undoFileChange(token: string): Promise<void> {
    const document = this.documentUndo.get(token)
    if (document) {
      const owner = this.connected.find((c) => c.id === document.serverId)
      if (!owner) throw new Error(`Cannot undo: ${document.serverId} is not connected.`)
      const result = await owner.client.callTool({ name: UNDO_TOOL, arguments: { token: document.token } })
      if (result.isError) {
        const blocks = Array.isArray(result.content) ? result.content : []
        throw new Error(`Undo failed: ${blocks.map((b) => (b.type === 'text' ? b.text : '')).join(' ')}`)
      }
      this.documentUndo.delete(token)
      return
    }
    const record = this.fileUndo.get(token)
    if (!record) throw new Error('This file change can no longer be undone.')
    const current = await this.readFile(record.serverId, record.path)
    if (current !== record.after) {
      throw new Error(`Cannot undo ${record.path}: its contents changed after the agent edit.`)
    }
    const tool = record.before === null ? 'delete_file' : 'write_file'
    if (!this.hasTool(`${record.serverId}__${tool}`)) {
      throw new Error(`Cannot undo ${record.path}: ${record.serverId} does not provide ${tool}.`)
    }
    const result = await this.callTool(
      `${record.serverId}__${tool}`,
      record.before === null
        ? { path: record.path }
        : { path: record.path, content: record.before },
      { trackFileChange: false }
    )
    if (result.text.startsWith('Tool error:')) throw new Error(`Undo failed: ${result.text}`)
    this.fileUndo.delete(token)
  }

  private fileMutation(
    qualifiedName: string,
    args: Record<string, unknown>
  ): { serverId: string; toolName: 'write_file' | 'edit_file'; path: string } | null {
    const [serverId, ...toolParts] = qualifiedName.split(SEP)
    const toolName = toolParts.join(SEP)
    if (
      (toolName !== 'write_file' && toolName !== 'edit_file') ||
      args.dryRun === true ||
      typeof args.path !== 'string' ||
      (toolName === 'write_file' && typeof args.content !== 'string')
    ) {
      return null
    }
    return { serverId, toolName, path: args.path }
  }

  private async readFile(serverId: string, path: string): Promise<string | null> {
    const qualified = this.hasTool(`${serverId}__read_text_file`)
      ? `${serverId}__read_text_file`
      : `${serverId}__read_file`
    if (!this.hasTool(qualified)) {
      throw new Error(`Cannot safely inspect ${path}: ${serverId} has no read_file tool.`)
    }
    const result = await this.callTool(qualified, { path }, { preserveWhitespace: true })
    if (!result.text.startsWith('Tool error:')) return result.text
    if (/\bENOENT\b|no such file|does not exist|resource not found/i.test(result.text)) return null
    throw new Error(`Cannot safely inspect ${path}: ${result.text}`)
  }

  /** Connection outcome for one server, for the Pantry UI. */
  getRuntime(id: string): { connected: boolean; toolCount: number; error?: string } | undefined {
    return this.runtime.get(id)
  }

  /** How long one tool call may take before it is given up on. 0 waits as long as
   * the server does. A call that exceeds it fails with a message that says the
   * outcome is unknown. */
  toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS

  /**
   * Execute a qualified tool call. Returns a text rendering of the tool's
   * content blocks (for feeding back to the model as a tool message) plus any
   * image blocks the tool produced, so the caller can surface them to the user
   * (e.g. on the Napkin panel) instead of discarding the bytes.
   *
   * `options.signal` cancels the call (the user pressed Stop) and
   * `options.timeoutMs` overrides `toolTimeoutMs` for this call.
   */
  async callTool(
    qualifiedName: string,
    args: Record<string, unknown>,
    options: {
      signal?: AbortSignal
      timeoutMs?: number
      previewId?: string
      trackFileChange?: boolean
      preserveWhitespace?: boolean
      /** The calling chat, passed to the Documents tools. */
      context?: ChatContext
      /** Build and check a Documents write without saving it. */
      preview?: boolean
    } = {}
  ): Promise<McpToolResult> {
    const owner = this.connected.find((c) => c.toolNames.has(qualifiedName))
    if (!owner) throw new Error(`No connected server owns tool "${qualifiedName}"`)
    const originalName = owner.toolNames.get(qualifiedName)!
    const refused = this.officeFileRefusal(owner, originalName, args)
    if (refused) return { text: refused, images: [] }
    let documentsMeta: DocumentsRequestMeta | undefined
    if (owner.documents) documentsMeta = { ...options.context, ...(options.preview ? { mode: 'preview' } : {}) }
    if (documentsMeta && options.previewId) {
      const preview = this.documentPreviews.get(options.previewId)
      this.documentPreviews.delete(options.previewId)
      if (!preview || preview.qualifiedName !== qualifiedName || preview.args !== JSON.stringify(args)) {
        throw new Error('The document preview expired or no longer matches this tool call. Try the change again.')
      }
      if (preview.error) return { text: preview.error, images: [] }
      documentsMeta = { ...preview.context, mode: 'commit', stagedId: preview.stagedId }
    }
    const mutation = options.trackFileChange === false ? null : this.fileMutation(qualifiedName, args)
    let snapshot: FileSnapshot | undefined
    let activePreviewId = documentsMeta ? undefined : options.previewId
    if (mutation) {
      if (options.previewId) {
        snapshot = this.filePreviews.get(options.previewId)
        if (
          !snapshot ||
          snapshot.qualifiedName !== qualifiedName ||
          snapshot.path !== mutation.path ||
          JSON.stringify(snapshot.args) !== JSON.stringify(args)
        ) {
          this.filePreviews.delete(options.previewId)
          throw new Error('The filesystem preview expired or no longer matches this tool call. Review it again before continuing.')
        }
      } else {
        const preview = await this.previewFileMutation(qualifiedName, args)
        activePreviewId = preview?.id
        snapshot = preview ? this.filePreviews.get(preview.id) : undefined
      }
      const current = await this.readFile(mutation.serverId, mutation.path)
      if (current !== snapshot?.before) {
        if (activePreviewId) this.filePreviews.delete(activePreviewId)
        throw new Error(`The contents of ${mutation.path} changed after its preview. Review the change again before applying it.`)
      }
    }

    const timeout = options.timeoutMs ?? this.toolTimeoutMs
    const limit = timeout > 0 ? Math.min(timeout, NO_TOOL_TIMEOUT_MS) : NO_TOOL_TIMEOUT_MS
    let result: Awaited<ReturnType<Client['callTool']>>
    try {
      const meta = documentsMeta ? { _meta: { [META_KEY]: documentsMeta } } : {}
      result = await owner.client.callTool({ name: originalName, arguments: args, ...meta }, undefined, {
        signal: options.signal,
        timeout: limit,
        // A server that reports progress shows it is still working. The SDK only
        // asks servers for progress when a handler is given.
        onprogress: () => {},
        resetTimeoutOnProgress: true
      })
    } catch (err) {
      if (activePreviewId) this.filePreviews.delete(activePreviewId)
      const transport = owner.client.transport
      // A restarted HTTP server can reject its old session without closing the
      // client transport. Reconnect for future calls, but never replay this one.
      const httpDisconnected = transport instanceof StreamableHTTPClientTransport &&
        (isTransientNetworkError(err) ||
          (transport.sessionId !== undefined && err instanceof StreamableHTTPError && err.code === 404))
      if (httpDisconnected) {
        this.disconnect(owner.id, owner.client, String(err))
        await this.closeClient(owner.id, owner.client)
      }
      // A Stop is rejected by the SDK as a timeout; it is not one.
      if (options.signal?.aborted) throw err
      if (httpDisconnected || (err instanceof McpError && err.code === ErrorCode.ConnectionClosed)) {
        throw new Error(
          `Lost the connection to ${owner.id} while running ${originalName}; ` +
            'the outcome is unknown, so check the current state before retrying.',
          { cause: err }
        )
      }
      if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) {
        throw new Error(
          `Timed out after ${Math.round(limit / 1000)} seconds waiting for ${originalName}; ` +
            'the outcome is unknown, so check the current state before retrying.'
        )
      }
      throw err
    }

    // Flatten MCP content blocks. Text blocks feed the model as usual. Image
    // blocks would blow up the context window if inlined, so they're pulled out
    // and returned separately for the caller to display; the model sees a short
    // placeholder that tells it the image was already shown to the user.
    const blocks = Array.isArray(result.content) ? result.content : []
    const parts: string[] = []
    const images: McpToolImage[] = []
    for (const block of blocks) {
      if (block.type === 'text') {
        parts.push(block.text)
      } else if (block.type === 'image' && typeof block.data === 'string') {
        const mimeType =
          typeof block.mimeType === 'string' && /^image\//i.test(block.mimeType)
            ? block.mimeType
            : 'image/png'
        images.push({ data: block.data, mimeType })
        parts.push('[image shown to the user on the napkin panel]')
      } else {
        parts.push(`[${block.type} content omitted]`)
      }
    }
    const joined = parts.join('\n')
    const text = options.preserveWhitespace ? joined : joined.trim()
    const output = result.isError ? `Tool error: ${text || 'unknown error'}` : text || '(tool returned no content)'
    if (activePreviewId) this.filePreviews.delete(activePreviewId)
    const written = owner.documents
      ? (result._meta?.[META_KEY] as DocumentsResultMeta | undefined)
      : undefined
    if (written && !result.isError) {
      if (!written.undoToken) return { text: output, images, documents: written }
      const undoToken = randomUUID()
      this.documentUndo.set(undoToken, { serverId: owner.id, token: written.undoToken })
      return {
        text: output,
        images,
        documents: written,
        fileChange: {
          path: written.path,
          diff: written.diff,
          undoToken,
          ...(written.warning ? { warning: written.warning } : {})
        }
      }
    }
    if (!mutation || result.isError || !snapshot) return { text: output, images }

    try {
      const after = await this.readFile(mutation.serverId, mutation.path)
      if (after === null) {
        return {
          text: output,
          images,
          fileChange: {
            path: mutation.path,
            diff: snapshot.diff,
            warning: 'The file was changed, but its final contents could not be read for undo.'
          }
        }
      }
      const canUndo = snapshot.before !== null || this.hasTool(`${mutation.serverId}__delete_file`)
      const undoToken = canUndo ? randomUUID() : undefined
      if (undoToken) {
        this.fileUndo.set(undoToken, {
          serverId: mutation.serverId,
          path: mutation.path,
          before: snapshot.before,
          after
        })
      }
      return {
        text: output,
        images,
        fileChange: {
          path: mutation.path,
          diff: snapshot.diff,
          ...(undoToken ? { undoToken } : {}),
          ...(!canUndo ? { warning: 'This server does not provide delete_file, so a newly created file cannot be undone.' } : {})
        }
      }
    } catch (err) {
      return {
        text: output,
        images,
        fileChange: {
          path: mutation.path,
          diff: snapshot.diff,
          warning: `Change was applied, but undo could not be prepared: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
  }

  private async closeClient(id: string, client: Client): Promise<void> {
    try {
      await client.close()
    } catch (err) {
      console.warn(`[mcp] failed to close "${id}":`, err)
    }
  }

  async closeAll(): Promise<void> {
    this.generation++
    this.reloading = false
    this.filePreviews.clear()
    this.fileUndo.clear()
    this.documentPreviews.clear()
    this.documentUndo.clear()
    const clients = [...this.connected.map(({ id, client }) => [id, client] as const), ...this.opening]
    this.connected = []
    this.opening.clear()
    this.runtime.clear()
    this.closing = Promise.all([
      this.closing,
      ...clients.map(([id, client]) => this.closeClient(id, client))
    ]).then(() => undefined)
    await this.closing
  }
}
