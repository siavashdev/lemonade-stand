import type { AgentMode, DoneReason, SavedPlan } from '@shared/types'
import { REASON_TEXT } from '@shared/end-reasons'
import { planChecklist } from '@shared/plan-pin'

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

/** First words of the note that tells a turn about the chat's mode and plan. It is
 * written afresh every turn, so it is never saved. */
export const PLAN_CONTEXT_PREFIX = note('About planning:')

/** What the model is told at the start of a turn, or null when there is nothing. */
export function planContextNote(mode: AgentMode, plan: SavedPlan | null): string | null {
  const lines: string[] = []
  if (mode === 'plan') {
    lines.push(
      'Plan first mode is on: you may look things up, but nothing can be changed until the ' +
        'user approves a plan. If the message asks for work to be done, save the plan with ' +
        'update_plan (include a short summary), say briefly what it does and stop. If it asks a ' +
        'question, just answer it.'
    )
    if (plan) {
      lines.push(
        'This is the saved plan. Revise it if the user asks; if they ask you to carry it out, ' +
          'call start_plan.'
      )
    }
  } else if (!plan) {
    return null
  } else if (plan.status === 'running') {
    lines.push(
      'The user asked you to carry on with this plan. Do the next unfinished step and update ' +
        'the plan as you go. Anything the message above changes comes first.'
    )
  } else {
    lines.push(
      `This plan is ${plan.status === 'draft' ? 'not started' : 'paused'}. Deal with the user's ` +
        'message first. Do not carry on with the plan or change it unless the message asks you ' +
        'to. If it does ask you to carry on, call update_plan to mark the next step ' +
        'in-progress, then work through it.'
    )
  }
  if (plan) lines.push(planChecklist(plan.steps))
  return `${PLAN_CONTEXT_PREFIX} ${lines.join('\n')}`
}

/** The result of a call that changes things, made while changes are held back. */
export function heldCallResult(mode: AgentMode): string {
  return note(
    mode === 'plan'
      ? 'Not executed: in Plan first mode nothing is changed until the user approves a plan. ' +
          'Put this step in the plan with update_plan instead.'
      : 'Not executed: the user sent a message, so reply to it now. Changes wait until they ' +
          'say to continue.'
  )
}

/** The model kept trying to change things while changes were held back. */
export function heldStopNote(): string {
  return note('Do not call any more tools. Reply to the user now, in a few words.')
}

/** Plan first, and the turn is ending without a saved plan. */
export function savePlanNote(): string {
  return note(
    'No plan is saved yet. If the user wants work done, save it with update_plan now, with a ' +
      'short summary. If they only wanted an answer, make none and just confirm briefly.'
  )
}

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
