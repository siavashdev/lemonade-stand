import type { DoneReason } from './types'

/** The reason, as a phrase that fits "the previous turn ended early (...)". */
export const REASON_TEXT: Record<DoneReason, string> = {
  final: 'finished',
  interrupted: 'the app closed before the turn finished',
  aborted: 'the user stopped it',
  error: 'an error occurred',
  step_limit: 'the step limit was reached',
  failure_streak: 'tool calls kept failing',
  repeat_guard: 'a tool call kept repeating',
  repetition: 'the reply kept repeating itself',
  length: 'the reply hit the output limit',
  overflow: "the request did not fit the model's context window",
  empty_reply: 'the model kept returning empty replies',
  paused: 'the agent paused to check in with the user'
}

/** Early ends after which the composer offers a one-click "Continue". A Stop or an
 * error is the user's or the server's doing and is handled elsewhere. */
export const CONTINUABLE_REASONS: readonly DoneReason[] = [
  'interrupted',
  'step_limit',
  'failure_streak',
  'repeat_guard',
  'repetition',
  'length',
  'empty_reply',
  'paused'
]

/** The message the Continue button sends. */
export const CONTINUE_MESSAGE = 'Continue where you left off.'
export const CONTINUE_INTERRUPTED_MESSAGE = 'Continue from the saved checkpoint. Verify the current state before retrying any action that may have already made a change.'

/** The message sent when the user runs a plan from the plan bar. */
export const RUN_PLAN_MESSAGE = 'Go ahead with the plan.'

/** One sentence for the transcript when a turn ends early, or null when the end
 * needs no notice (a normal finish, a Stop, or an error that is already shown). */
export function endNotice(reason: DoneReason | undefined, stepLimit?: number): string | null {
  switch (reason) {
    case 'interrupted':
      return 'The app closed before this turn finished. Review the saved changes before continuing; an in-flight tool may have completed.'
    case 'step_limit':
      return stepLimit
        ? `Stopped at the step limit (${stepLimit} steps). Send "Continue" to keep going.`
        : 'Stopped at the step limit. Send "Continue" to keep going.'
    case 'failure_streak':
      return 'Stopped because tool calls kept failing. Check the last tool results, then continue or change the approach.'
    case 'repeat_guard':
      return 'Stopped because the agent kept repeating the same tool call. Send a new message to continue.'
    case 'repetition':
      return 'Stopped because the model kept repeating itself. Try again, or turn thinking off.'
    case 'length':
      return 'The reply was cut off at the output limit. Raise the reply limit or ask for a shorter answer.'
    case 'overflow':
      return "Stopped because the request did not fit the model's context window."
    case 'empty_reply':
      return 'Stopped because the model kept returning empty replies.'
    case 'paused':
      return 'Paused after replying to you. Click Continue to carry on.'
    default:
      return null
  }
}
