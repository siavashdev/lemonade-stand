import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'

// Tool output is the biggest thing that fills the context window: a page snapshot or
// a file read can be tens of thousands of tokens. Three layers keep it in check:
//   1. boundToolResult  caps one result when it arrives (head + tail are kept);
//   2. pruneToolResults trims or clears old results before any model-based summary;
//   3. trimForStorage   shrinks old results in the history that is saved with a chat.

const CHARS_PER_TOKEN = 4

const BASE_CAP = 16_000
const LARGE_CONTEXT_TOKENS = 100_000
const LARGE_CAP = 32_000
const XL_CONTEXT_TOKENS = 200_000
const XL_CAP = 64_000
const MAX_SHARE_OF_CONTEXT = 0.3
const MIN_CAP = 2_000

/** How many characters of one tool result go into the conversation whole. A
 * non-positive `override` (the AGENT_TOOL_RESULT_MAX_CHARS setting) disables the cap. */
export function resolveResultCap(contextTokens: number, override?: number): number {
  if (override !== undefined && Number.isFinite(override)) {
    return override > 0 ? Math.floor(override) : Number.POSITIVE_INFINITY
  }
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return BASE_CAP
  const tier =
    contextTokens >= XL_CONTEXT_TOKENS
      ? XL_CAP
      : contextTokens >= LARGE_CONTEXT_TOKENS
        ? LARGE_CAP
        : BASE_CAP
  const share = Math.floor(contextTokens * MAX_SHARE_OF_CONTEXT) * CHARS_PER_TOKEN
  return Math.max(MIN_CAP, Math.min(tier, share))
}

export interface BoundedText {
  text: string
  truncated: boolean
  /** Characters left out of the middle. */
  omitted: number
}

// Never cut between the two halves of a surrogate pair.
function safeEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end
  const code = text.charCodeAt(end - 1)
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end
}

function safeStart(text: string, start: number): number {
  if (start <= 0 || start >= text.length) return start
  const code = text.charCodeAt(start)
  return code >= 0xdc00 && code <= 0xdfff ? start + 1 : start
}

/** Keep the start and end of `text` within `maxChars`, with a notice about the middle. */
export function boundToolResult(text: string, maxChars: number): BoundedText {
  if (text.length <= maxChars) return { text, truncated: false, omitted: 0 }
  const notice = (omitted: number): string =>
    `\n\n[... ${omitted} characters omitted from the middle of this result. Ask for a narrower ` +
    'slice (a selector, a line range, a smaller page) if you need the rest. ...]\n\n'
  const room = Math.max(200, maxChars - notice(text.length).length)
  const headEnd = safeEnd(text, Math.floor(room * 0.65))
  const tailStart = safeStart(text, text.length - Math.floor(room * 0.35))
  const omitted = tailStart - headEnd
  return {
    text: text.slice(0, headEnd) + notice(omitted) + text.slice(tailStart),
    truncated: true,
    omitted
  }
}

const TRIM_MARKER = 'characters trimmed to save context'
const CLEARED_PREFIX = '[Old tool result cleared'

/** First and last `keep` characters of `text`, marking what was cut. */
export function trimMiddle(text: string, keep: number): string {
  if (text.length <= keep * 2) return text
  const headEnd = safeEnd(text, keep)
  const tailStart = safeStart(text, text.length - keep)
  return `${text.slice(0, headEnd)}\n[... ${tailStart - headEnd} ${TRIM_MARKER} ...]\n${text.slice(tailStart)}`
}

function toolCallNames(messages: readonly ChatCompletionMessageParam[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue
    for (const call of m.tool_calls) {
      if (call.type === 'function') names.set(call.id, call.function.name)
    }
  }
  return names
}

/** Index of the Nth most recent assistant message: everything from there on is
 * protected from pruning. Equals the message count when there are fewer than N. */
function protectedFrom(messages: readonly ChatCompletionMessageParam[], turns: number): number {
  let seen = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant' && ++seen === turns) return i
  }
  return 0
}

export interface PruneOptions {
  /** Usable context in tokens (the window minus the reserve for the reply). */
  budgetTokens: number
  /** Tokens the request takes right now. */
  usedTokens: number
  /** Results of this many of the latest assistant turns are left alone. */
  protectAssistantTurns?: number
  /** Results longer than this are trimmed once the request is 30% of the budget. */
  softMinChars?: number
  softKeepChars?: number
  softStartRatio?: number
  /** Old results are cleared once the request is 50% of the budget and at least
   * this many characters of them remain. */
  hardStartRatio?: number
  hardMinChars?: number
  /** Clear old results regardless of the thresholds (the server refused the prompt). */
  force?: boolean
}

export interface PruneResult {
  softTrimmed: number
  cleared: number
  savedChars: number
}

/**
 * Shrink old tool results in place: long ones are trimmed to their first and last
 * lines, and when the request is still large the oldest are replaced by a one-line
 * placeholder. The latest results are never touched, so the model keeps the data it
 * is working with. Idempotent: results already trimmed or cleared are skipped.
 */
export function pruneToolResults(
  messages: ChatCompletionMessageParam[],
  options: PruneOptions
): PruneResult {
  const result: PruneResult = { softTrimmed: 0, cleared: 0, savedChars: 0 }
  const budget = Math.max(1, options.budgetTokens)
  const softStart = options.softStartRatio ?? 0.3
  const hardStart = options.hardStartRatio ?? 0.5
  const softMin = options.softMinChars ?? 4_000
  const softKeep = options.softKeepChars ?? 1_500
  const hardMin = options.hardMinChars ?? 50_000
  let used = options.usedTokens

  if (!options.force && used < budget * softStart) return result

  const cutoff = protectedFrom(messages, options.protectAssistantTurns ?? 3)
  const eligible: number[] = []
  for (let i = 0; i < cutoff; i++) {
    const m = messages[i]
    if (m.role === 'tool' && typeof m.content === 'string' && !m.content.startsWith(CLEARED_PREFIX)) {
      eligible.push(i)
    }
  }
  const content = (i: number): string => (messages[i] as { content: string }).content
  const setContent = (i: number, text: string): void => {
    const before = content(i).length
    ;(messages[i] as { content: string }).content = text
    result.savedChars += before - text.length
    used -= Math.ceil((before - text.length) / CHARS_PER_TOKEN)
  }

  for (const i of eligible) {
    const text = content(i)
    if (text.length > softMin && !text.includes(TRIM_MARKER)) {
      setContent(i, trimMiddle(text, softKeep))
      result.softTrimmed++
    }
  }

  const prunable = eligible.reduce((sum, i) => sum + content(i).length, 0)
  if (options.force || (used >= budget * hardStart && prunable >= hardMin)) {
    const names = toolCallNames(messages)
    for (const i of eligible) {
      if (used <= budget * hardStart) break
      const id = (messages[i] as { tool_call_id: string }).tool_call_id
      const text = content(i)
      const label = names.get(id) ?? 'a tool'
      setContent(i, `${CLEARED_PREFIX}: ${label} returned ${text.length} characters]`)
      result.cleared++
    }
  }
  return result
}

/** A copy of `messages` fit for saving with a conversation: tool results older
 * than the latest few assistant turns are trimmed, so a long agentic turn doesn't
 * leave megabytes on disk. The latest results stay whole for the next turn. */
export function trimForStorage(
  messages: readonly ChatCompletionMessageParam[]
): ChatCompletionMessageParam[] {
  const cutoff = protectedFrom(messages, 3)
  return messages.map((m, i) => {
    if (
      i >= cutoff ||
      m.role !== 'tool' ||
      typeof m.content !== 'string' ||
      m.content.length <= 4_000 ||
      m.content.includes(TRIM_MARKER) ||
      m.content.startsWith(CLEARED_PREFIX)
    ) {
      return m
    }
    return { ...m, content: trimMiddle(m.content, 1_500) }
  })
}
