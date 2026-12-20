import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import type { PlanStep } from '@shared/types'
import { PLAN_PIN_PREFIX, renderPlanPin } from '@shared/plan-pin'
import {
  MAX_RECIPE_CHARS,
  parseRecipeAppendix,
  parseRecipeBlocks,
  type RecipeBlock
} from '@shared/recipes'
import { contentText } from '../lemonade/transcript'
import { isHarnessNote } from './notes'

// Folding older messages into a summary so a long conversation fits the context
// window. What makes it safe:
//   - the cut is chosen by size (how much recent context to keep), not by message
//     boundary, so it also works inside one long turn of many tool calls;
//   - a tool call and its results are never separated;
//   - the user's current request is kept word for word, so the conversation always
//     has a user message and the model knows what it is working on;
//   - recipes the user attached are pinned verbatim, however many times the
//     conversation is compacted.

/** First line of the system message that carries the summary. */
export const SUMMARY_PREFIX = 'Summary of the conversation so far:'
/** First line of the system message that carries the user's pinned recipes. */
export const RULES_PREFIX =
  'Rules to keep following (recipes the user attached earlier in this conversation):'

const RULES_MAX_CHARS = MAX_RECIPE_CHARS + 4_000
const SUMMARY_MAX_CHARS = 6_000
const FALLBACK_KEEP_MESSAGES = 4
// A fold is a model call, so it has to be worth one: at least this many tokens of
// older messages to summarize (the current request, kept word for word, does not
// count), and a conversation that ends up at least this much smaller.
const MIN_FOLDED_TOKENS = 400
const MIN_SAVED_TOKENS = 200
// The least room the verbatim tail is sized from, however little the tool
// definitions leave of the window.
const MIN_KEEP_TOKENS = 300

export interface CompactionDeps {
  /** Condense `messages` (and an earlier summary) into the structured summary. */
  summarize(
    messages: ChatCompletionMessageParam[],
    priorSummary: string,
    signal?: AbortSignal
  ): Promise<string>
}

export interface CompactionOptions {
  /** Usable context in tokens (the window minus the reserve for the reply). */
  budgetTokens: number
  /** Tokens the request spends on things that are not messages (the tool
   * definitions); the verbatim tail is sized from what is left of the budget. */
  overheadTokens?: number
  /** The live plan, pinned again after the fold. */
  plan?: PlanStep[]
  signal?: AbortSignal
  /** Recent context to keep word for word. Defaults to a share of the budget. */
  keepRecentTokens?: number
  /** Fold even a short conversation (manual compaction, or the server refused the prompt). */
  force?: boolean
  /** Keep less verbatim: the server refused the prompt, so the estimate was too low. */
  aggressive?: boolean
}

/** Rough size of one message. Images count a flat amount, not their base64 length. */
export function estimateMessageTokens(m: ChatCompletionMessageParam): number {
  let chars = 20
  if (Array.isArray(m.content)) {
    for (const part of m.content) {
      chars += (part as { type?: string }).type === 'image_url' ? 4_000 : JSON.stringify(part).length
    }
  } else {
    chars += JSON.stringify(m.content ?? '').length
  }
  const calls = (m as { tool_calls?: unknown }).tool_calls
  if (calls) chars += JSON.stringify(calls).length
  return Math.ceil(chars / 4)
}

/** Index of the user's current request: the latest real user message, not one the
 * app injected. -1 when there is none. */
export function findRequestIndex(messages: readonly ChatCompletionMessageParam[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'user' && !isHarnessNote(m.content)) return i
  }
  return -1
}

/** Where the kept tail starts: far enough back to hold `keepTokens` of recent
 * messages, and never in the middle of a tool call and its results. 0 means there
 * is nothing worth folding. */
function chooseCut(
  body: readonly ChatCompletionMessageParam[],
  keepTokens: number,
  force: boolean
): number {
  let cut = 0
  let accumulated = 0
  for (let i = body.length - 1; i > 0; i--) {
    accumulated += estimateMessageTokens(body[i])
    if (accumulated >= keepTokens) {
      cut = i
      break
    }
  }
  if (cut === 0 && force) {
    cut = Math.max(0, body.length - FALLBACK_KEEP_MESSAGES)
    // Prefer to start the tail at a user message when one is left to start at.
    for (let j = cut; j < body.length; j++) {
      if (body[j].role === 'user') {
        cut = j
        break
      }
    }
  }
  while (cut > 0 && body[cut].role === 'tool') cut--
  // Do not start the kept messages with a reply whose question was just folded away.
  if (cut > 1 && body[cut].role === 'assistant' && body[cut - 1].role === 'user') cut--
  return cut
}

function recipesIn(messages: readonly ChatCompletionMessageParam[]): RecipeBlock[] {
  const found: RecipeBlock[] = []
  for (const m of messages) {
    if (m.role === 'user') found.push(...parseRecipeAppendix(contentText(m.content)).recipes)
  }
  return found
}

/** The pinned-recipes message, newest recipes kept when it has to be cut short. A
 * recipe too long for the message on its own is cut, never dropped. */
function renderRulesPin(blocks: RecipeBlock[]): string {
  if (blocks.length === 0) return ''
  const rendered = blocks.map((b) => `### Recipe: ${b.name}\n${b.body.trim()}`)
  let total = RULES_PREFIX.length
  let first = rendered.length
  while (first > 0 && total + rendered[first - 1].length + 2 <= RULES_MAX_CHARS) {
    total += rendered[--first].length + 2
  }
  if (first === rendered.length) {
    const room = RULES_MAX_CHARS - RULES_PREFIX.length - 2
    return `${RULES_PREFIX}\n\n${rendered[rendered.length - 1].slice(0, room)}`
  }
  return `${RULES_PREFIX}\n\n${rendered.slice(first).join('\n\n')}`
}

/**
 * Replace the older part of `messages` by a summary, in place. Returns false, with
 * `messages` untouched, when there is nothing worth folding or the summary could not
 * be produced.
 */
export async function compactConversation(
  messages: ChatCompletionMessageParam[],
  deps: CompactionDeps,
  options: CompactionOptions
): Promise<boolean> {
  let sysEnd = 0
  while (sysEnd < messages.length && messages[sysEnd].role === 'system') sysEnd++

  // Leading system messages: keep the app's own prompt, fold a previous summary,
  // carry the pinned recipes forward, and drop the old plan pin (a fresh one follows).
  const kept: ChatCompletionMessageParam[] = []
  let priorSummary = ''
  const pinned = new Map<string, RecipeBlock>()
  for (let i = 0; i < sysEnd; i++) {
    const m = messages[i]
    const text = typeof m.content === 'string' ? m.content : ''
    if (text.startsWith(SUMMARY_PREFIX)) {
      priorSummary = text.slice(SUMMARY_PREFIX.length).trim()
    } else if (text.startsWith(RULES_PREFIX)) {
      for (const block of parseRecipeBlocks(text.slice(RULES_PREFIX.length))) {
        pinned.set(block.name, block)
      }
    } else if (!text.startsWith(PLAN_PIN_PREFIX)) {
      kept.push(m)
    }
  }

  const body = messages.slice(sysEnd)
  if (body.length < 2) return false

  const budget = Math.max(1, options.budgetTokens)
  // The tool definitions take their share of the window, so the verbatim tail is
  // sized from what is left for the conversation.
  const room = Math.max(MIN_KEEP_TOKENS, budget - Math.max(0, options.overheadTokens ?? 0))
  let keepTokens =
    options.keepRecentTokens ?? Math.min(20_000, Math.floor(room * (options.aggressive ? 0.15 : 0.35)))
  const requestIndex = findRequestIndex(body)
  let cut = 0
  for (let attempt = 0; attempt < 3 && cut <= 0; attempt++) {
    const candidate = chooseCut(body, keepTokens, !!options.force)
    keepTokens = Math.floor(keepTokens / 2)
    // The request is kept word for word wherever the cut falls, so it is not worth
    // summarizing: a fold has to cover enough other messages to be worth a model call.
    let foldable = 0
    for (let i = 0; i < candidate; i++) {
      if (i !== requestIndex) foldable += estimateMessageTokens(body[i])
    }
    if (candidate > 0 && foldable >= MIN_FOLDED_TOKENS) cut = candidate
  }
  if (cut <= 0) return false

  const head = body.slice(0, cut)
  const tail = body.slice(cut)
  let summary: string
  try {
    summary = (await deps.summarize(head, priorSummary, options.signal)).trim()
  } catch {
    return false
  }
  if (!summary || options.signal?.aborted) return false
  if (summary.length > SUMMARY_MAX_CHARS) summary = `${summary.slice(0, SUMMARY_MAX_CHARS)}...`

  const requestFolded = requestIndex >= 0 && requestIndex < cut

  // Recipes carried by messages that are folded away are pinned; those still in
  // the kept messages (or in the request that is kept verbatim) are already there.
  // A recipe attached again, in an edited form, counts as the newest: it moves to the
  // end, so it is the last to be let go when the pin is full.
  for (const block of recipesIn(head)) {
    pinned.delete(block.name)
    pinned.set(block.name, block)
  }
  for (const block of recipesIn(tail)) pinned.delete(block.name)
  if (requestFolded) {
    for (const block of recipesIn([body[requestIndex]])) pinned.delete(block.name)
  }

  const rebuilt: ChatCompletionMessageParam[] = [
    ...kept,
    { role: 'system', content: `${SUMMARY_PREFIX}\n${summary}` }
  ]
  const planPin = renderPlanPin(options.plan)
  if (planPin) rebuilt.push({ role: 'system', content: planPin })
  const rulesPin = renderRulesPin([...pinned.values()])
  if (rulesPin) rebuilt.push({ role: 'system', content: rulesPin })
  if (requestFolded) rebuilt.push(body[requestIndex])
  rebuilt.push(...tail)

  // A fold that saves next to nothing only costs a model call and a summary.
  const sizeOf = (list: readonly ChatCompletionMessageParam[]): number =>
    list.reduce((sum, m) => sum + estimateMessageTokens(m), 0)
  if (sizeOf(rebuilt) > sizeOf(messages) - MIN_SAVED_TOKENS) return false

  messages.splice(0, messages.length, ...rebuilt)
  return true
}
