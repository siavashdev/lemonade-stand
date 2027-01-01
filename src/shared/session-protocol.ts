import type {
  AgentMode, ApprovalDecision, ChatMessage, MessageAttachment, PermissionMode, Recipe,
  RunMode, SavedPlan, SessionSummary, TranscriptEntry, TurnOptions
} from './types'
import type { QueuedInfluence, SessionPatch, SessionRuntime, SharedSessionAction } from './sessions'
import { buildRecipeAppendix } from './recipes'

export interface SessionInput {
  text: string
  attachments?: MessageAttachment[]
  recipeIds?: string[]
  change?: { mode?: AgentMode; plan?: SavedPlan | null }
}

export interface SessionTurn {
  message: ChatMessage
  entry: TranscriptEntry
  options: TurnOptions
}

export type SessionCommand =
  | { type: 'create'; sessionId: string }
  | { type: 'select'; sessionId: string }
  | { type: 'open'; sessionId: string }
  | { type: 'send'; sessionId: string; input: SessionInput }
  | { type: 'influence'; sessionId: string; item: QueuedInfluence }
  | { type: 'cancel'; sessionId: string }
  | { type: 'patch'; sessionId: string; patch: SessionPatch }
  | { type: 'add_entry'; sessionId: string; entry: TranscriptEntry }
  | { type: 'answer'; sessionId: string; kind: 'approval' | 'limit' | 'plan' | 'napkin' | 'pitcher'; id: string; decision?: ApprovalDecision | boolean | RunMode | null; choice?: string; result?: { saved: boolean; name: string } }
  | { type: 'compact'; sessionId: string }
  | { type: 'breakdown'; sessionId: string }
  | { type: 'retry_save'; sessionId: string }
  | { type: 'remove'; sessionId: string; fallbackId: string }
  | { type: 'rename'; sessionId: string; title: string }
  | { type: 'pin'; sessionId: string; pinned: boolean }
  | { type: 'fork'; sessionId: string; newId: string; index: number; action: 'branch' | 'edit' | 'regenerate'; text?: string }
  | { type: 'reset'; sessionId: string }
  | { type: 'claim_returned'; sessionId: string; ids: string[] }

export interface SessionSnapshot {
  clientId: string
  sequence: number
  activeId: string
  sessions: SessionRuntime[]
  permissionModeLock?: PermissionMode | null
  history: SessionSummary[]
  historyError?: string
  returned: Record<string, QueuedInfluence[]>
}

export interface SessionBroadcast {
  sequence: number
  action?: SharedSessionAction
  origin?: string
  target?: string
  history?: SessionSummary[]
  historyError?: string
}

export interface SessionCommandResult {
  ok: boolean
  message?: string
}

export function isPermissionMode(mode: unknown): mode is PermissionMode {
  return mode === 'manual' || mode === 'ask-per-tool' || mode === 'allow-all'
}

export function buildSessionTurn(
  input: SessionInput, options: TurnOptions, roots: string[], recipes: Recipe[], documents = false
): SessionTurn {
  const attached = recipes.filter((r) => r.enabled && input.recipeIds?.includes(r.id))
  const content = buildUserContent(input.text, input.attachments ?? [], roots, documents)
  const appendix = buildRecipeAppendix(attached)
  const modelContent = !appendix ? content : typeof content === 'string'
    ? content + appendix
    : content.map((part, index) =>
      index === content.findIndex((p) => p.type === 'text') && part.type === 'text'
        ? { ...part, text: part.text + appendix } : part)
  return {
    message: { role: 'user', content: modelContent },
    entry: {
      kind: 'user', text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(attached.length ? { recipes: attached.map((r) => r.name), recipeIds: attached.map((r) => r.id) } : {})
    },
    options
  }
}

function normalizeFsPath(p: string): string {
  return p.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase()
}

function isPathReachable(filePath: string, roots: string[]): boolean {
  const file = normalizeFsPath(filePath)
  return roots.some((root) => {
    const r = normalizeFsPath(root)
    return file === r || file.startsWith(r + '\\')
  })
}

// What the Documents tools can open wherever it is, when a user attaches it.
const DOCUMENT_SOURCES = /\.(docx|dotx|xlsx|csv|tsv|json|md|markdown|txt)$/i

export function buildUserContent(
  text: string, attachments: MessageAttachment[], roots: string[], documents = false
): ChatMessage['content'] {
  const withPath = attachments.filter((a): a is MessageAttachment & { path: string } => !!a.path)
  const reachable = withPath.filter((a) => isPathReachable(a.path, roots))
  const outside = withPath.filter((a) => !isPathReachable(a.path, roots) && !(a.kind === 'image' && a.dataUrl))
  const forDocuments = documents ? outside.filter((a) => DOCUMENT_SOURCES.test(a.path)) : []
  const unreachable = outside.filter((a) => !forDocuments.includes(a))
  const blocks: string[] = []
  if (reachable.length) blocks.push(`Attached files (available on disk):\n${reachable.map((a) => `- ${a.path}`).join('\n')}`)
  if (forDocuments.length) {
    blocks.push('Attached files only the documents tools can open (.docx and .xlsx to read or change, others as ' +
      `data_file or markdown_file):\n${forDocuments.map((a) => `- ${a.path}`).join('\n')}`)
  }
  if (unreachable.length) {
    blocks.push('These attached files are OUTSIDE the folders your filesystem tools can access, so you ' +
      'cannot open them. Do not attempt to read them. Tell the user to move the file into an ' +
      `allowed folder, or to grant access to its location from the Pantry:\n${unreachable.map((a) => `- ${a.name} (${a.path})`).join('\n')}`)
  }
  const composed = blocks.length ? `${text ? `${text}\n\n` : ''}${blocks.join('\n\n')}` : text
  const images = attachments.filter((a) => a.kind === 'image' && a.dataUrl)
  if (!images.length) return composed || '(see attached files)'
  return [
    ...(composed ? [{ type: 'text' as const, text: composed }] : []),
    ...images.map((a) => ({ type: 'image_url' as const, image_url: { url: a.dataUrl! } }))
  ]
}
