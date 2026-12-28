import type { AgentMode, InfluenceMode, MessageContentPart } from '../../shared/types'

export type InfluenceContent = string | MessageContentPart[]

export interface InfluenceItem {
  id: string
  content: InfluenceContent
  /** A follow-up is a new request made once the work is done, so it is not framed
   * as a change of direction. */
  followUp?: boolean
}

/**
 * Carries mid-turn user messages ("influences") into a running agent turn.
 *
 * A normal influence waits in the queue until the loop reaches its next step
 * boundary. An interrupt additionally aborts the model completion that is in
 * flight, so the loop can discard it and re-ask with the influence included.
 * A follow-up waits apart until the agent is about to give its final answer.
 */
export class InfluenceChannel {
  private queue: InfluenceItem[] = []
  private followUps: InfluenceItem[] = []
  private completion: AbortController | null = null
  private interrupted = false

  /** Queue an influence. Returns true when it cut short an in-flight completion. */
  push(item: InfluenceItem, mode: InfluenceMode): boolean {
    if (mode === 'followup') {
      this.followUps.push({ ...item, followUp: true })
      return false
    }
    this.queue.push(item)
    if (mode !== 'interrupt' || !this.completion || this.completion.signal.aborted) return false
    this.interrupted = true
    this.completion.abort()
    return true
  }

  hasPending(): boolean {
    return this.queue.length > 0
  }

  hasFollowUp(): boolean {
    return this.followUps.length > 0
  }

  /** The agent is done: make the waiting follow-ups the next thing it works on. */
  promoteFollowUps(): void {
    this.queue.push(...this.followUps.splice(0))
  }

  drain(): InfluenceItem[] {
    return this.queue.splice(0)
  }

  /** Register the controller of the completion now running (null once it ends). */
  bindCompletion(controller: AbortController | null): void {
    this.completion = controller
    if (controller) this.interrupted = false
  }

  /** True once if the last completion was aborted by an interrupt. */
  consumeInterrupt(): boolean {
    const was = this.interrupted
    this.interrupted = false
    return was
  }
}

/** The mode arrives over IPC, so anything unrecognised falls back to the gentlest one. */
export function normalizeInfluenceMode(mode: unknown): InfluenceMode {
  return mode === 'interrupt' || mode === 'followup' ? mode : 'step'
}

/** Frame an influence so the model knows it arrived mid-task, and what the chat's
 * mode wants done with it. */
export function wrapInfluence(
  content: InfluenceContent,
  mode: AgentMode = 'hands-free'
): InfluenceContent {
  const lead = `${INFLUENCE_LEADS[mode]}\n\n`
  if (typeof content === 'string') return `${lead}${content}`
  return [{ type: 'text', text: lead }, ...content]
}

const INFLUENCE_LEADS: Record<AgentMode, string> = {
  'check-in':
    'The user sent this while you were still working. Reply to it first, in text. Do not ' +
    'change anything until they say to continue; you may look things up to answer.',
  plan:
    'The user sent this while you were still working on the plan. Reply to it and take it ' +
    'into account in the plan; nothing can be changed yet.',
  'hands-free':
    'The user sent this while you were still working. If it asks a question, answer it in ' +
    'text. Take it into account right away (update the plan if you have one) and carry on ' +
    'from where you are.'
}
