// What the app and its Documents server agree on. Kept apart from the server so the
// app does not bundle it.

/** The catalog's launcher for the bundled server. */
export const DOCUMENTS_COMMAND = 'lemonade-documents'
/** Request and result metadata: which chat is calling, and preview/commit/undo. */
export const META_KEY = 'lemonade/documents'
export const UNDO_TOOL = 'doc_undo'
export const WRITE_TOOLS = ['doc_create', 'doc_edit', 'sheet_create', 'sheet_edit']

export type OfficeKind = 'word' | 'excel'
/** The tools loaded up front for each kind of file, to keep prompts small. */
export const PRELOAD_TOOLS: Record<OfficeKind, string[]> = {
  word: ['doc_outline', 'doc_read', 'doc_create', 'doc_edit'],
  excel: ['doc_outline', 'doc_read', 'sheet_create', 'sheet_edit']
}

export interface ChatContext {
  sessionId: string
  /** The chat's title when its folder is first needed. */
  chatName: string
  /** Files attached to this chat, readable wherever they are. */
  attachments: string[]
}

export interface DocumentsRequestMeta extends Partial<ChatContext> {
  /** 'preview' builds and checks without saving; 'commit' saves that preview. */
  mode?: 'preview' | 'commit'
  stagedId?: string
}

export interface DocumentsResultMeta {
  path: string
  diff: string
  stagedId?: string
  undoToken?: string
  warning?: string
}
