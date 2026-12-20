import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import { parseRecipeAppendix } from '@shared/recipes'

// What the summarizer reads when older messages are folded away. The old version
// printed "ROLE: content", which hid every tool call (an assistant turn that only
// calls tools has no text) and passed tool results through at full size. This one
// names each call with its arguments, shortens every result, leaves out the recipe
// text (it is pinned separately, word for word) and fits the whole into a budget.

export interface TranscriptOptions {
  /** The whole transcript is cut to this many characters, oldest messages first. */
  maxChars: number
  userChars?: number
  assistantChars?: number
  toolResultChars?: number
  toolArgsChars?: number
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}... [${text.length - max} more characters]`
}

function clipEnds(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.7)
  const tail = max - head
  return `${text.slice(0, head)}... [${text.length - max} characters left out] ...${text.slice(-tail)}`
}

/** The text of a message's content: a string, or the text parts of a multimodal one. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      const p = part as { type?: string; text?: string }
      return p?.type === 'text' ? (p.text ?? '') : '[image]'
    })
    .join('\n')
}

export function renderTranscript(
  messages: readonly ChatCompletionMessageParam[],
  options: TranscriptOptions
): string {
  const userChars = options.userChars ?? 3_000
  const assistantChars = options.assistantChars ?? 3_000
  const toolResultChars = options.toolResultChars ?? 2_000
  const toolArgsChars = options.toolArgsChars ?? 400

  const names = new Map<string, string>()
  const blocks: string[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      const parsed = parseRecipeAppendix(contentText(m.content))
      const recipes =
        parsed.recipes.length > 0
          ? `\n[Recipe instructions attached: ${parsed.recipes.map((r) => r.name).join(', ')}; kept separately]`
          : ''
      blocks.push(`USER: ${clip(parsed.text.trim(), userChars)}${recipes}`)
    } else if (m.role === 'assistant') {
      const parts: string[] = []
      const text = contentText(m.content).trim()
      if (text) parts.push(`ASSISTANT: ${clip(text, assistantChars)}`)
      if (Array.isArray(m.tool_calls)) {
        for (const call of m.tool_calls) {
          if (call.type !== 'function') continue
          names.set(call.id, call.function.name)
          parts.push(
            `ASSISTANT CALLED ${call.function.name}(${clip(call.function.arguments ?? '', toolArgsChars)})`
          )
        }
      }
      if (parts.length > 0) blocks.push(parts.join('\n'))
    } else if (m.role === 'tool') {
      const label = names.get(m.tool_call_id) ?? 'tool'
      blocks.push(`TOOL RESULT (${label}): ${clipEnds(contentText(m.content).trim(), toolResultChars)}`)
    }
  }

  let total = blocks.reduce((sum, b) => sum + b.length + 1, 0)
  let first = 0
  while (total > options.maxChars && first < blocks.length - 1) total -= blocks[first++].length + 1
  const kept = blocks.slice(first).join('\n')
  return first > 0 ? `[${first} earlier messages left out]\n${kept}` : kept
}
