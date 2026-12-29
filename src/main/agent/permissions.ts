// Which tool calls may run without a prompt: the footer's permission mode plus
// what the user has already allowed in each chat. Grants are held in memory only,
// so one never outlives the app.

import type { ApprovalDecision, PermissionMode } from '../../shared/types'

export function isPermissionMode(mode: unknown): mode is PermissionMode {
  return mode === 'manual' || mode === 'ask-per-tool' || mode === 'allow-all'
}

interface ToolRef {
  /** The Pantry server that provides the function. */
  server: string
  /** The function's qualified name. */
  qualified: string
}

interface ChatGrants {
  servers: Set<string>
  functions: Set<string>
}

export class ToolGrants {
  private readonly chats = new Map<string, ChatGrants>()

  /** Whether a call may run without asking. A server grant only counts in
   * 'ask-per-tool', so going back to 'manual' asks for each function again. */
  allows(sessionId: string, mode: PermissionMode, { server, qualified }: ToolRef): boolean {
    if (mode === 'allow-all') return true
    const chat = this.chats.get(sessionId)
    if (!chat) return false
    return chat.functions.has(qualified) || (mode === 'ask-per-tool' && chat.servers.has(server))
  }

  /** Remember the answer to a prompt and return whether the call may run. */
  decide(sessionId: string, decision: ApprovalDecision, { server, qualified }: ToolRef): boolean {
    if (decision === 'always') this.chat(sessionId).functions.add(qualified)
    if (decision === 'always-server') this.chat(sessionId).servers.add(server)
    return decision !== 'deny'
  }

  private chat(sessionId: string): ChatGrants {
    let chat = this.chats.get(sessionId)
    if (!chat) {
      chat = { servers: new Set(), functions: new Set() }
      this.chats.set(sessionId, chat)
    }
    return chat
  }
}
