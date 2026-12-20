import type { DoneReason } from '@shared/types'
import { REASON_TEXT } from '@shared/end-reasons'

// Every message the app (not the user) adds to the conversation lives here: the
// nudges that keep a turn going, the warnings about guards stepping in, and the
// instructions for the final report when a turn has to stop. They all start with
// one label so the model can tell them from the user, and the system prompt says
// they never override the user's own instructions.

export const NOTE_LABEL = '[Lemonade Stand note, not from the user]'

/** Prefix `text` with the label that marks it as coming from the app. */
export function note(text: string): string {
  return `${NOTE_LABEL} ${text}`
}

// Nudges written before notes carried a label. Saved conversations still hold
// them, and compaction must not mistake one for the user's request.
const LEGACY_NOTE_PREFIXES = [
  'You are working through a multi-step task but have not laid out a plan yet.',
  'Your plan still has unfinished steps:',
  'Your last reply was rejected because its tool call arguments were not valid JSON',
  'Your last 3 tool turns all failed.'
]

/** True for a message the app injected, as opposed to one the user typed. */
export function isHarnessNote(content: unknown): boolean {
  const text = typeof content === 'string' ? content : firstText(content)
  if (!text) return false
  return text.startsWith(NOTE_LABEL) || LEGACY_NOTE_PREFIXES.some((p) => text.startsWith(p))
}

function firstText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const part = content.find(
    (p): p is { type: 'text'; text: string } =>
      !!p && typeof p === 'object' && (p as { type?: unknown }).type === 'text'
  )
  return part?.text ?? ''
}

/** Defang the label inside untrusted text (a tool result, a web page) so it can't
 * pass itself off as a message from the app. */
export function neutralizeNoteLabel(text: string): string {
  return text.replace(/\[\s*Lemonade Stand note/gi, '[quoted text: Lemonade Stand note')
}

const unfinishedList = (titles: string[]): string => titles.join('; ')

/** The model answered without text or a tool call. */
export function resumeEmptyNote(options: {
  reasoningOnly?: boolean
  /** The reply ended as a request for a tool call, but held none. */
  toolStop?: boolean
  unfinishedSteps?: string[]
}): string {
  const base = options.reasoningOnly
    ? 'Your last reply contained only reasoning, with no answer and no tool call. Continue the ' +
      "user's request from where you are: call the next tool, or write the final answer now. " +
      'Do not restate your reasoning, restart, or repeat completed steps.'
    : options.toolStop
      ? 'Your last reply ended as a request for a tool call, but it contained no tool call, so ' +
        "nothing ran. Continue the user's request from where you are: send the call you meant, " +
        'or give the final answer if everything is done. Do not restart or repeat completed steps.'
      : "Your last reply was empty. Continue the user's request from where you are: call the next " +
        'tool, or give the final answer if everything is done. Do not restart or repeat completed steps.'
  const steps = options.unfinishedSteps ?? []
  return note(
    steps.length > 0 ? `${base} Your plan still has unfinished steps: ${unfinishedList(steps)}.` : base
  )
}

/** The model stopped with a text answer while its own plan still has open steps. */
export function planUnfinishedNote(unfinishedSteps: string[]): string {
  return note(
    `Your plan still has unfinished steps: ${unfinishedList(unfinishedSteps)}. Keep working: ` +
      'perform each remaining step with the appropriate tool, update the plan as you complete ' +
      'them, and give your final summary only once every step is done.'
  )
}

export function forcePlanNote(): string {
  return note(
    'You are working through a multi-step task but have not laid out a plan yet. Before taking ' +
      'any more actions, call the update_plan tool to list the steps as a short todo list. Then ' +
      'continue with the work.'
  )
}

/** The server rejected a tool call whose JSON was malformed. */
export function parseFailureNote(): string {
  return note(
    'Your last reply was rejected because its tool call arguments were not valid JSON (likely ' +
      'badly escaped). Retry the step with short, valid JSON arguments: split large payloads ' +
      '(such as file contents) into smaller calls, or take a different approach.'
  )
}

/** A tool call was cut off by the output limit and nothing ran. */
export function cutOffCallNote(): string {
  return note(
    'Your last reply hit the output limit in the middle of a tool call, so nothing ran. Send the ' +
      'call again with smaller arguments, for example write large content in several parts.'
  )
}

/** Several tool turns in a row failed: point back at the user's own rules first. */
export function reflectNote(): string {
  return note(
    'Several tool calls in a row have failed. Re-read the user\'s instructions: if they say what ' +
      'to do when something cannot be done (skip it, mark it, ask), do exactly that and move on ' +
      'to the next item. Otherwise change your approach with a different tool or different ' +
      'arguments. Do not repeat a call that already failed.'
  )
}

/** Tool calls kept failing: end with a report instead of another attempt. */
export function wrapUpNote(): string {
  return note(
    'Tool calls have kept failing. Do not call any more tools. Report what is done, what ' +
      'remains, the blocking error (quote it) and the exact next step you recommend.'
  )
}

/** Appended to a tool result when the same call has been made several times in a row. */
export function repeatNote(count: number): string {
  return note(
    `You have called this tool with identical arguments ${count} times in a row. Repeating it ` +
      "will not help. Change your approach, apply the user's fallback rule, or finish with what " +
      'you have.'
  )
}

/** Appended to a tool result when one tool has been called many times in a row. */
export function sameToolNote(tool: string, count: number): string {
  return note(
    `You have called ${tool} ${count} times in a row without using any other tool. If these ` +
      'calls are not making progress, change your approach.'
  )
}

/** Appended to a tool result when a tool keeps returning the same output. */
export function sameResultNote(tool: string, count: number): string {
  return note(
    `${tool} returned the same result ${count} times in a row. Repeating it will not help; ` +
      'change your approach or finish with what you have.'
  )
}

/** The call was not run because it had been repeated too often. */
export function repeatBlockedResult(tool: string, count: number): string {
  return note(
    `Not executed: ${tool} was called with the same arguments ${count} times in a row, so this ` +
      'turn was stopped.'
  )
}

/** A call that was never run because the turn ended or was stopped first. */
export function notExecutedResult(): string {
  return note('Not executed: the turn was stopped before this call ran.')
}

/** The streamed reply started repeating itself and was cut off. */
export function repetitionRetryNote(): string {
  return note(
    'Your previous reply was stopped because it started repeating itself. Continue the ' +
      "user's request: take the next useful step or give the final answer. Do not repeat the " +
      'earlier passage.'
  )
}

/** A turn that already used tools ended with an announcement and no action. */
export function announceNote(): string {
  return note(
    'You said what you would do next but did not call a tool. Do it now with the appropriate ' +
      'tool, or, if the task is complete, give the final summary.'
  )
}

/** The last model call of a turn that must end: report, don't act. */
export function finalizeNote(): string {
  return note(
    'Your turn ended without a final reply. Give results, not progress: say what was done and ' +
      'what was not. Do not call tools in this step.'
  )
}

/** A scheduled run used up its step budget. */
export function stepBudgetNote(): string {
  return note(
    'The step budget for this run is used up. Do not call tools. Summarise what is done, what ' +
      'remains and what the next step would be.'
  )
}

/** Stored after an early end so the next turn knows the last tool call may have run. */
export function interruptionNote(reason: DoneReason): string {
  return note(
    `The previous turn ended early (${REASON_TEXT[reason]}). A tool call may have partly run, so ` +
      'check the current state before repeating it.'
  )
}

/** A tool call that never returned a result (the turn was stopped first). */
export const INTERRUPTED_RESULT =
  'Not confirmed: the run was interrupted before this tool call returned, so it may have ' +
  'partly run. Check the current state before repeating it.'
