/** The kinds of model server the app knows how to talk to. */
export type ServerKind = 'lemonade' | 'ollama' | 'openai'

/** The kind chosen in the connection editor; 'auto' works it out from the server. */
export type ServerType = ServerKind | 'auto'

export function isServerType(value: unknown): value is ServerType {
  return value === 'auto' || value === 'lemonade' || value === 'ollama' || value === 'openai'
}

export const SERVER_NAMES: Record<ServerKind, string> = {
  lemonade: 'Lemonade',
  ollama: 'Ollama',
  openai: 'OpenAI-compatible'
}

/** The choices in the connection editor. `address` is filled in when picked. */
export const SERVER_TYPES: { value: ServerType; label: string; address?: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'lemonade', label: 'Lemonade', address: 'http://localhost:13305/api/v1' },
  { value: 'ollama', label: 'Ollama', address: 'http://localhost:11434/v1' },
  { value: 'openai', label: 'OpenAI-compatible' }
]

/** What the screens need to know about the connected server. */
export interface ServerInfo {
  /** Lemonade until another kind is recognised. */
  kind: ServerKind
  /** False when the context size is set on the server and only shown here. */
  contextEditable: boolean
  /** Why this server isn't being used, when it isn't. */
  blocked?: string
}
