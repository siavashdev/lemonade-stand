import type { PermissionMode } from '@shared/types'
import { InfluenceChannel } from './influence'

/** One interactive agent turn in flight. */
export interface Turn {
  readonly sessionId: string
  readonly abort: AbortController
  readonly influence: InfluenceChannel
  permissionMode: PermissionMode
}

/**
 * The interactive turns running right now, one per chat session, so several
 * sessions can work side by side without one cancelling or steering another.
 */
export class TurnRegistry {
  private readonly turns = new Map<string, Turn>()

  /** How many turns are registered (a stopped turn counts until it ends). */
  get active(): number {
    return this.turns.size
  }

  get(sessionId: string): Turn | undefined {
    return this.turns.get(sessionId)
  }

  /**
   * Register a turn for `sessionId`. One still registered under the same id has
   * lost its owner (the renderer only sends when the session is idle), so it is
   * aborted and replaced. Other sessions' turns are never touched.
   */
  begin(
    sessionId: string,
    permissionMode: PermissionMode = 'manual'
  ): { turn: Turn; replaced: boolean } {
    const stale = this.turns.get(sessionId)
    stale?.abort.abort()
    const turn: Turn = {
      sessionId,
      abort: new AbortController(),
      influence: new InfluenceChannel(),
      permissionMode
    }
    this.turns.set(sessionId, turn)
    return { turn, replaced: stale !== undefined }
  }

  /** Unregister a finished turn, unless a newer turn already replaced it. */
  end(turn: Turn): void {
    if (this.turns.get(turn.sessionId) === turn) this.turns.delete(turn.sessionId)
  }

  /** Abort one session's turn. Returns whether it had one registered. */
  cancel(sessionId: string): boolean {
    const turn = this.turns.get(sessionId)
    turn?.abort.abort()
    return turn !== undefined
  }

  /** Abort every turn. Returns how many were registered. */
  cancelAll(): number {
    const turns = [...this.turns.values()]
    for (const turn of turns) turn.abort.abort()
    return turns.length
  }
}

interface OpenPrompt<T> {
  sessionId: string
  resolve: (answer: T) => void
}

/**
 * Questions the agent loop is blocked on (a tool approval, the step-limit
 * question, ...), each owned by the session whose turn is waiting. Cancelling a
 * session declines only its own prompts, so stopping one session can't answer
 * or deny another's.
 */
export class PromptBroker<T> {
  private readonly open = new Map<string, OpenPrompt<T>>()

  /** @param declined What a cancelled prompt resolves with (deny, stop, no choice). */
  constructor(private readonly declined: T) {}

  get size(): number {
    return this.open.size
  }

  /** Register prompt `id` for a session; the loop awaits the returned promise. */
  ask(id: string, sessionId: string): Promise<T> {
    return new Promise<T>((resolve) => {
      this.open.set(id, { sessionId, resolve })
    })
  }

  /** Deliver the user's answer. False when the prompt was already settled. */
  answer(id: string, answer: T): boolean {
    const prompt = this.open.get(id)
    if (!prompt) return false
    this.open.delete(id)
    prompt.resolve(answer)
    return true
  }

  /** Answer one session's prompts. Returns how many were open. */
  answerSession(sessionId: string, answer: T): number {
    return this.settle((prompt) => prompt.sessionId === sessionId, answer)
  }

  /** Decline one session's prompts. Returns how many were open. */
  cancel(sessionId: string): number {
    return this.answerSession(sessionId, this.declined)
  }

  /** Decline every prompt. Returns how many were open. */
  cancelAll(): number {
    return this.settle(() => true, this.declined)
  }

  private settle(matches: (prompt: OpenPrompt<T>) => boolean, answer: T): number {
    let count = 0
    for (const [id, prompt] of [...this.open]) {
      if (!matches(prompt)) continue
      this.open.delete(id)
      prompt.resolve(answer)
      count++
    }
    return count
  }
}
