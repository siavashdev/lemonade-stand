import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import { INTERRUPTED_RESULT } from './notes'

// The conversation sent to the model has to stay structurally valid: every tool
// result must answer a tool call, every tool call must get a result, and no empty
// assistant message may sit in it (an empty reply in the history teaches the model
// to answer with nothing again). Stopping a turn mid-call, an aborted reply or an
// older app version can leave a history that breaks these rules.

export interface SanitizeResult {
  messages: ChatCompletionMessageParam[]
  /** Empty assistant messages and orphaned tool results removed. */
  dropped: number
  /** Results made up for tool calls that never returned one. */
  synthesized: number
  /** Assistant messages that carried leftover reasoning fields. */
  stripped: number
}

function hasText(content: unknown): boolean {
  if (typeof content === 'string') return content.trim().length > 0
  if (Array.isArray(content)) {
    return content.some((part) => {
      const p = part as { type?: string; text?: string }
      return p?.type === 'text' ? !!p.text?.trim() : !!p
    })
  }
  return false
}

/** An assistant message with neither text nor tool calls. */
export function isEmptyAssistant(m: ChatCompletionMessageParam): boolean {
  if (m.role !== 'assistant') return false
  const calls = (m as { tool_calls?: unknown }).tool_calls
  const hasCalls = Array.isArray(calls) && calls.length > 0
  return !hasCalls && !hasText(m.content)
}

function callIds(m: ChatCompletionMessageParam): { id: string }[] {
  if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) return []
  return m.tool_calls.filter((c) => c && typeof c.id === 'string')
}

/** The same list with its structure repaired. Does not modify its input. */
export function sanitizeHistory(input: readonly ChatCompletionMessageParam[]): SanitizeResult {
  const out: ChatCompletionMessageParam[] = []
  let dropped = 0
  let synthesized = 0
  let stripped = 0
  let pending = new Set<string>()

  const flushPending = (): void => {
    for (const id of pending) {
      out.push({ role: 'tool', tool_call_id: id, content: INTERRUPTED_RESULT })
      synthesized++
    }
    pending = new Set()
  }

  for (const m of input) {
    if (m.role === 'assistant') {
      flushPending()
      if (isEmptyAssistant(m)) {
        dropped++
        continue
      }
      const raw = m as unknown as Record<string, unknown>
      const emptyCalls = Array.isArray(raw.tool_calls) && raw.tool_calls.length === 0
      let clean: ChatCompletionMessageParam = m
      if ('reasoning_content' in raw || 'reasoning' in raw || emptyCalls) {
        const copy = { ...raw }
        delete copy.reasoning_content
        delete copy.reasoning
        if (emptyCalls) delete copy.tool_calls
        clean = copy as unknown as ChatCompletionMessageParam
        stripped++
      }
      out.push(clean)
      pending = new Set(callIds(clean).map((c) => c.id))
    } else if (m.role === 'tool') {
      if (pending.delete(m.tool_call_id)) out.push(m)
      else dropped++
    } else {
      flushPending()
      out.push(m)
    }
  }
  flushPending()
  return { messages: out, dropped, synthesized, stripped }
}

/** Repair `messages` in place (the loop works on the caller's array). */
export function sanitizeInPlace(messages: ChatCompletionMessageParam[]): SanitizeResult {
  const result = sanitizeHistory(messages)
  if (result.dropped + result.synthesized + result.stripped > 0) {
    messages.splice(0, messages.length, ...result.messages)
  }
  return result
}
