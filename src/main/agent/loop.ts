import type {
  ChatCompletionMessage,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool
} from 'openai/resources/chat/completions'
import type {
  AgentEvent,
  AgentMode,
  ChatMessage,
  ContextBreakdown,
  DoneReason,
  Napkin,
  NapkinChoice,
  PitcherOutput,
  PitcherTrigger,
  PlanStep,
  RunMode,
  SavedPlan,
  TurnStats
} from '@shared/types'
import { recordTurnReceipt } from '@shared/turn-receipt'
import {
  PLAN_PIN_PREFIX,
  hasUnfinishedSteps,
  settlePlan,
  unfinishedPlanFrom
} from '@shared/plan-pin'
import { normalizeTrigger } from '@shared/schedule'
import type { LemonadeClient } from '../lemonade/client'
import type { ServerKind } from '@shared/servers'
import { RepetitionError, StallError } from '../lemonade/errors'
import { parseContextOverflow } from '../lemonade/models'
import { FilePreviewError, type McpManager } from '../mcp/manager'
import type { ChatContext, OfficeKind } from '../documents/protocol'
import { compactConversation, estimateMessageTokens, type CompactionDeps } from './compaction'
import { errorHint } from './error-hints'
import { LoopGuard, looksLikeUnfinishedAnnouncement, stableStringify } from './guards'
import { sanitizeHistory, sanitizeInPlace } from './history'
import { wrapInfluence, type InfluenceChannel, type InfluenceItem } from './influence'
import * as notes from './notes'
import { INTERRUPTED_RESULT, neutralizeNoteLabel } from './notes'
import { isBasePromptMessage } from './prompt'
import { describeUnknownTool, prepareToolArguments, resolveToolName } from './tool-args'
import {
  boundToolResult,
  pruneToolResults,
  resolveResultCap,
  trimForStorage
} from './tool-results'
import { basename, dirname, isAbsolute } from 'path'

// Asks the user to approve a single tool call. Resolves true to proceed, false
// to skip. May instead resolve an object carrying a human-readable `reason` for
// a denial , used so a headless Pitcher pour can explain that a tool was blocked
// because it isn't in the task's allow-list (not "denied by the user"). The main
// process implements this by prompting the renderer; a non-interactive caller
// can pass a function that always resolves true.
export type ApproveResult = boolean | { allowed: boolean; reason?: string; filePreviewId?: string }
export type ApproveFn = (params: {
  server: string
  tool: string
  qualified: string
  args: unknown
}) => Promise<ApproveResult>

// Asked when the agent exhausts its step budget without a final answer.
// Resolves true to grant another budget and keep going, false to stop. The main
// process implements this by prompting the renderer; a non-interactive caller
// can omit it, in which case the agent ends the turn with a progress report.
export type ContinueFn = (steps: number) => Promise<boolean>

// Presents a multiple-choice clarifying question to the user and resolves with
// the id of the option they picked. The main process implements this by
// prompting the renderer (the choices render in the Napkin panel) and awaiting
// the reply. A non-interactive caller can omit it, in which case `ask_napkin`
// falls back to telling the model to ask in plain text.
export type AskNapkinFn = (params: {
  title: string
  prompt: string
  choices: NapkinChoice[]
}) => Promise<string>

// Proposes a new scheduled task ("Pitcher") for the user to review and confirm in
// a pre-filled editor. Resolves once they save it (saved:true) or cancel
// (saved:false); the built-in `create_pitcher` tool feeds that outcome back to
// the model. Deliberately only wired for INTERACTIVE turns , a headless pour is
// never given this callback, so a scheduled task can't create or steer other
// scheduled tasks. The draft carries NO tool whitelist: the user grants tools
// themselves in the editor, so the agent can never auto-grant capabilities.
export type ProposePitcherFn = (draft: {
  name: string
  prompt: string
  trigger: PitcherTrigger
  output: PitcherOutput
  allowedTools: string[]
}) => Promise<{ saved: boolean; name: string }>

// Safety valve: if the model calls only `update_plan` this many turns in a row
// without doing any real work, stop rather than spin forever on plan edits.
const MAX_PLAN_ONLY_STREAK = 8

// Once a task has done this many real-work turns without ever planning, force a
// single planning round-trip (Option B). Kept at 1 so the plan appears early,
// as soon as the model takes a second action without a plan, while a task that
// finishes in a single tool call stays plan-free.
const FORCE_PLAN_AFTER = 1
// Looking things up (read-only tools) needs no plan until it has gone on this long.
const FORCE_PLAN_AFTER_LOOKUPS = 3
// Forcing a plan drops the reply that was just generated. One carrying this much tool
// input (a file's content) took too long to produce to be thrown away for that.
const FORCE_PLAN_MAX_ARG_CHARS = 2000

// Replies whose calls were all held back (see holdsChanges). After this many the
// model is told to reply with tools off, so it cannot go on trying.
const MAX_HELD_TURNS = 3

// If the model tries to stop while its plan still has unfinished steps (e.g.
// after a mid-task compaction confused it), nudge it to keep going. Bounded so
// a model that genuinely can't finish isn't looped forever.
const MAX_PLAN_FINISH_NUDGES = 3

// Notes that ask a stalled model to carry on (empty replies, an unfinished plan,
// an announcement without action), at most this many in one turn.
const MAX_RESUME_NOTES = 5

// An empty reply is retried this many times before the turn is wrapped up.
const MAX_EMPTY_RETRIES = 2

// A model call that fails for a recoverable reason (the server choked on the
// model's malformed tool-call JSON, a 5xx, a dropped connection) is retried
// until this many attempts in total, then reported to the user.
const MAX_MODEL_ATTEMPTS = 3

// A reply cut off by the reply cap is retried with the cap doubled, at most this
// many times for one model call and never beyond MAX_REPLY_CAP tokens. The raised
// cap stays for the rest of the turn; the count starts over with the next call.
const MAX_CAP_ESCALATIONS = 3
const MAX_REPLY_CAP = 32_768
// With no room left to raise the cap, a tool call cut off this many times ends the turn.
const MAX_CUT_OFF_CALLS = 2

// Failed tool turns (every real call failed) in a row. After three, and again after
// six and nine, the model is pointed back at the user's own fallback rules and tools
// stay on. Failing on item after item is the job going on (the user said what to do
// with an item that cannot be done), so the turn is only wrapped up with a report
// when the same call has failed this many times: that is a retry loop, not progress.
const REFLECT_AT_FAILED_TURNS = 3
const MAX_REFLECTIONS = 3
const WRAP_UP_AT_SAME_CALL = 5

// The system prompt and the tool definitions are sent with every request. When they
// take more than this share of the context window the user is told once, because a
// window that is already full leaves no room for the work itself.
const TOOL_BUDGET_WARN_SHARE = 0.4

// A tool result this short is not cut further to make a request fit.
const MIN_SHRUNK_RESULT_CHARS = 2_000

const TOOL_FAILURE_HINT =
  "\n\n(This tool call failed. Work out why, then retry with corrected arguments or take a " +
  "different approach. If the user's instructions say what to do when it cannot be done, do " +
  'that.)'

type ModelFailure = 'parse' | 'truncated' | 'transient' | 'repetition'

/**
 * Whether a failed chat completion is worth another attempt. `parse` is the
 * server rejecting the model's own tool-call JSON (the model should adjust);
 * `truncated` is the same rejection for JSON that simply ends early because the
 * reply hit its length cap; `repetition` is a reply that was stopped for looping;
 * `transient` is a server/connection hiccup or a stalled request. Everything else
 * (aborts, auth, context overflow, unavailable models) is final.
 */
export function classifyModelFailure(err: unknown): ModelFailure | null {
  if (err instanceof RepetitionError) return 'repetition'
  if (err instanceof StallError) return 'transient'
  const text = err instanceof Error ? err.message : String(err)
  if (
    (err instanceof Error && err.name === 'AbortError') ||
    /request was aborted|aborterror/i.test(text) ||
    parseContextOverflow(text) ||
    /can't chat yet/i.test(text)
  ) {
    return null
  }
  if (/failed to parse tool call|json\.exception|parse_error/i.test(text)) {
    return /unexpected end of input|missing closing quote/i.test(text) ? 'truncated' : 'parse'
  }
  const status = (err as { status?: unknown } | null)?.status
  if (typeof status === 'number') {
    return status >= 500 || status === 408 || status === 429 ? 'transient' : null
  }
  if (
    /connection error|fetch failed|econnreset|econnrefused|etimedout|socket hang up|terminated|premature close|timed? ?out|returned no choices/i.test(
      text
    )
  ) {
    return 'transient'
  }
  return null
}

// Running tally of real (non-built-in) tool calls in one turn, so the loop can
// tell a turn where everything failed from one that made progress.
interface ToolOutcome {
  ok: number
  failed: number
  /** Identity (tool and arguments) of each failed call, to spot one call failing again. */
  calls: string[]
}

// A message the app put in to tell the model about the chat's plan: a pin (ours
// after a fold, or one an older version saved) or this turn's note. Never saved.
function isPlanMessage(m: ChatCompletionMessageParam): boolean {
  if (typeof m.content !== 'string') return false
  return m.role === 'system'
    ? m.content.startsWith(PLAN_PIN_PREFIX)
    : m.role === 'user' && m.content.startsWith(notes.PLAN_CONTEXT_PREFIX)
}

// Identifies a call by what it is asked to do, so the same call is the same call
// whatever the error says and a different page or file is a different one.
function callIdentity(tool: string, args: unknown): string {
  return `${tool}\0${stableStringify(args)}`
}

// A turn that has to end early for a reason of its own (a looping reply, a call
// repeated too often). Thrown from deep inside the loop and turned into the
// turn's end reason by `run`.
class TurnHalt extends Error {
  constructor(
    readonly reason: DoneReason,
    message: string
  ) {
    super(message)
    this.name = 'TurnHalt'
  }
}

// Everything one turn keeps track of besides the messages themselves.
interface TurnState {
  startedAt: number
  stats: TurnStats
  /** The message that carries the system prompt for this turn (never saved). */
  base: ChatCompletionMessageParam | null
  /** The reply cap for this turn: the configured one, raised after a cut-off reply. */
  replyCap: number
  escalations: number
  /** Replies that ended in the middle of a tool call with no room left to raise the cap. */
  cutOffCalls: number
  /** Thinking is off for the rest of the turn (a retry after an empty or looping reply). */
  thinkingOff: boolean
  repetitions: number
  emptyRetries: number
  resumeNotes: number
  announced: boolean
  guard: LoopGuard
  mode: AgentMode
  /** The chat's plan as it stands now, null when there is none. */
  plan: SavedPlan | null
  /** Plan first: the model was already asked to save its plan. */
  askedForPlan: boolean
  /** The user sent a message mid-turn: Check in holds changes back from then on. */
  messaged: boolean
  /** A message sent mid-turn has not had its reply yet. */
  replyOwed: boolean
  /** Calls not run because changes are held back, and replies holding only those. */
  heldCalls: number
  heldTurns: number
  approvePlan?: ApprovePlanFn
  failedTurns: number
  /** How many times each call has failed in this run of failures. */
  failedCalls: Map<string, number>
  /** Reminders of the user's rules sent in this run of failures. */
  reflections: number
  /** Set once the next model call must end the turn: no tools, just a report. */
  finalizing: DoneReason | null
  /** Set by a tool call that ends the turn (a repeat stop, a Stop). */
  halt: { reason: DoneReason; detail: string } | null
  /** The context window of the model, as last measured. */
  contextSize: number
  /** Estimated tokens the request took at the last pre-flight check. */
  promptTokens: number
  /** A reply that ended as a request for a tool call, with text but no call, was
   * already asked about this turn. */
  toolStopNoted: boolean
  /** What the host asked to be told about this run. */
  hooks?: RunHooks
  /** The chat behind the run, for tools that need to know it. */
  toolContext?: () => ChatContext
}

// Name of the built-in planning tool. It is not backed by an MCP server: the
// loop synthesizes it, handles its calls internally, and surfaces the plan to
// the UI. Kept flat (no `__` namespace) so it can't collide with a server tool.
const PLAN_TOOL = 'update_plan'
// Offered in Plan first only: asks the user to approve carrying out the saved plan.
const START_PLAN_TOOL = 'start_plan'
const DISCOVER_TOOLS = 'discover_tools'
const LOAD_TOOLS = 'load_tools'

const START_PLAN_TOOL_DEF: ChatCompletionTool = {
  type: 'function',
  function: {
    name: START_PLAN_TOOL,
    description:
      'Ask the user to approve carrying out the saved plan. Call it only when they ask you to ' +
      'run the plan (for example "go ahead"). They choose how it runs.',
    parameters: { type: 'object', properties: {} }
  }
}

const DISCOVER_TOOLS_TOOL_DEF: ChatCompletionTool = {
  type: 'function',
  function: {
    name: DISCOVER_TOOLS,
    description:
      'Find local MCP tools by server, name or description. Use this before attempting a task ' +
      'that may need a tool that is not already available. Discovery returns names only; ' +
      'call load_tools with the qualified names before using them.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional words to match against tool names and descriptions.'
        }
      }
    }
  }
}

const LOAD_TOOLS_TOOL_DEF: ChatCompletionTool = {
  type: 'function',
  function: {
    name: LOAD_TOOLS,
    description:
      'Load one or more discovered local MCP tools so they can be used in this turn. ' +
      'Pass their fully-qualified names exactly as returned by discover_tools.',
    parameters: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Fully-qualified names of the tools to load.'
        }
      },
      required: ['names']
    }
  }
}

// Schema for the built-in planning tool, appended to the MCP tool catalogue so
// the model can optionally lay out , and revise , a short todo list for
// multi-step work. The model always sends the full list; statuses drive the
// live checklist in the UI.
const PLAN_TOOL_DEF: ChatCompletionTool = {
  type: 'function',
  function: {
    name: PLAN_TOOL,
    description:
      'Create or revise a short todo plan for a multi-step task. Call this before ' +
      'starting non-trivial work to lay out the steps, then call it again as you ' +
      'progress to mark steps in-progress or completed. Always pass the FULL, ' +
      'current list of steps. Skip this for simple one-step requests.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'The full, ordered list of plan steps in their current state.',
          items: {
            type: 'object',
            properties: {
              title: {
                type: 'string',
                description: 'Short imperative description of the step.'
              },
              status: {
                type: 'string',
                enum: ['pending', 'in-progress', 'completed'],
                description: 'Current state of this step.'
              }
            },
            required: ['title', 'status']
          }
        },
        summary: {
          type: 'string',
          description: 'One or two sentences on the approach, shown to the user with the plan.'
        }
      },
      required: ['steps']
    }
  }
}

// Names of the built-in Napkin tools. Like `update_plan`, they are not backed by
// any MCP server: the loop synthesizes them, handles their calls internally, and
// surfaces the result to the UI. Kept flat (no `__` namespace) so they can't
// collide with a server tool.
const SHOW_NAPKIN_TOOL = 'show_napkin'
const ASK_NAPKIN_TOOL = 'ask_napkin'

// Built-in tool that lets the model PROPOSE a scheduled task the user confirms.
// Like the others it's synthesized (no MCP server) and handled in-process, and
// it's only offered to interactive turns (see `run`).
const CREATE_PITCHER_TOOL = 'create_pitcher'

// Talk of Word or Excel files that loads the Documents tools for them up front.
const OFFICE_TALK: Record<OfficeKind, RegExp> = {
  word: /\.(docx|dotx)\b|\bword (document|doc|file|report)\b/i,
  excel: /\.xlsx\b|\b(excel|spreadsheet|workbook)\b/i
}

// Every tool handled in-process rather than dispatched to an MCP server. Used to
// separate real (task-advancing) tool calls from the built-ins when deciding
// whether to force a planning round-trip.
const BUILTIN_TOOLS = new Set([
  PLAN_TOOL,
  START_PLAN_TOOL,
  SHOW_NAPKIN_TOOL,
  ASK_NAPKIN_TOOL,
  CREATE_PITCHER_TOOL,
  DISCOVER_TOOLS,
  LOAD_TOOLS
])

// Schema for `show_napkin`: lets the model display a rich artifact in the side
// panel to enrich a reply beyond plain text. Raw HTML / live browsing is
// deliberately not offered; the renderer sanitizes everything before display.
const SHOW_NAPKIN_TOOL_DEF: ChatCompletionTool = {
  type: 'function',
  function: {
    name: SHOW_NAPKIN_TOOL,
    description:
      'Show a rich artifact in the side "Napkin" panel to enrich your reply beyond plain text: ' +
      'a formatted code block the user can copy, rendered Markdown, a Mermaid diagram, an SVG ' +
      'drawing, or an image. Use it when a visual or copyable artifact genuinely helps (code, ' +
      'diagrams, tables, illustrations). Keep replying in text as usual; the napkin supplements it.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short heading for the panel.' },
        kind: {
          type: 'string',
          enum: ['code', 'markdown', 'mermaid', 'svg', 'image'],
          description:
            "The artifact type. 'code' = source code; 'markdown' = rich text; 'mermaid' = a " +
            "Mermaid diagram definition; 'svg' = raw SVG markup; 'image' = base64-encoded image bytes."
        },
        content: {
          type: 'string',
          description:
            'The artifact body: source text for code/markdown/mermaid/svg, or base64-encoded ' +
            'bytes (no data: prefix) for an image.'
        },
        language: {
          type: 'string',
          description: "For kind:'code', the language for display, e.g. 'ts', 'python', 'json'."
        },
        mimeType: {
          type: 'string',
          description: "For kind:'image', the image MIME type, e.g. 'image/png'."
        },
        alt: { type: 'string', description: "For kind:'image', descriptive alt text." }
      },
      required: ['title', 'kind', 'content']
    }
  }
}

// Schema for `ask_napkin`: a blocking, multiple-choice clarifying question. The
// loop pauses on the call until the user picks an option in the Napkin panel,
// then feeds their choice back to the model as the tool result.
const ASK_NAPKIN_TOOL_DEF: ChatCompletionTool = {
  type: 'function',
  function: {
    name: ASK_NAPKIN_TOOL,
    description:
      'Ask the user a multiple-choice clarifying question when their request is ambiguous and you ' +
      'need them to pick a direction before continuing. The choices appear as buttons in the ' +
      'Napkin panel; the loop pauses until the user selects one, then returns their choice to you. ' +
      'Prefer this over guessing when a decision materially changes what you do next.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short heading for the prompt.' },
        prompt: { type: 'string', description: 'The question to ask the user.' },
        choices: {
          type: 'array',
          description: 'The options to offer. Provide 2-6 concise choices.',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: 'Stable id returned when chosen. Defaults to the label.'
              },
              label: { type: 'string', description: 'The option text shown on the button.' }
            },
            required: ['label']
          }
        }
      },
      required: ['prompt', 'choices']
    }
  }
}

// Schema for `create_pitcher`: propose a scheduled task the user reviews and
// confirms. It does NOT create anything directly , the call opens a pre-filled
// editor (with the tools it needs pre-selected) where the user confirms the
// trigger and tool whitelist, so the model can never silently schedule work or
// grant itself tools , the human still confirms. Only offered to interactive
// turns (never during a pour).
const CREATE_PITCHER_TOOL_DEF: ChatCompletionTool = {
  type: 'function',
  function: {
    name: CREATE_PITCHER_TOOL,
    description:
      'Propose a new scheduled task (a "Pitcher") that re-runs a saved prompt on a trigger. Use ' +
      'this when the user asks to schedule, automate, or repeat a task (e.g. "every morning at ' +
      '8", "each time the app opens"). This does NOT create the task directly: it opens a ' +
      'pre-filled editor for the user to review and confirm, and THEY choose which tools (if any) ' +
      'the task may run , you cannot grant tools yourself. The task runs unattended with no ' +
      'conversation history, so write a clear, fully self-contained prompt.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Short title for the task, also used as the saved-conversation title.'
        },
        prompt: {
          type: 'string',
          description:
            'The full, self-contained instruction the task runs each time. It has no chat ' +
            'history, so include every piece of context it needs.'
        },
        trigger: {
          type: 'object',
          description: 'When the task runs.',
          properties: {
            type: {
              type: 'string',
              enum: ['daily', 'weekly', 'monthly', 'interval', 'on-open'],
              description:
                "'daily' fires at a local time each day; 'weekly' on chosen weekdays at a local " +
                "time (use for weekdays/weekends too); 'monthly' on a day of the month at a " +
                "local time; 'interval' repeats every N minutes while the app is open; " +
                "'on-open' runs once each app launch."
            },
            at: {
              type: 'string',
              description:
                "For 'daily', 'weekly' and 'monthly', the 24-hour local time as HH:MM, e.g. '08:00'."
            },
            days: {
              type: 'array',
              items: { type: 'string' },
              description:
                "For 'weekly', the weekdays to run on as names, e.g. ['Mon', 'Thu']. " +
                "'weekdays' means Mon-Fri."
            },
            day: {
              type: 'integer',
              description:
                "For 'monthly', the day of the month, 1-31 (a short month runs on its last day)."
            },
            everyMinutes: {
              type: 'integer',
              description: "For 'interval', minutes between runs (5 to 1440), e.g. 120 for every 2 hours."
            }
          },
          required: ['type']
        },
        output: {
          type: 'string',
          enum: ['napkin', 'chat'],
          description:
            "Where results are served: 'chat' (saved conversation) or 'napkin' (rich artifact " +
            "panel). Defaults to 'chat'."
        },
        allowedTools: {
          type: 'array',
          items: { type: 'string' },
          description:
            'The tools this task will need to run unattended, given as their EXACT names as they ' +
            'appear in the tools available to you now (e.g. a filesystem or fetch tool). These are ' +
            'pre-selected in the review editor so the user only has to confirm; names that do not ' +
            'match a real tool are ignored, and the user can add or remove any before saving.'
        }
      },
      required: ['name', 'prompt', 'trigger']
    }
  }
}

// A model reply split into its optional chain-of-thought ("reasoning") and the
// clean, user-facing answer.
interface SplitReply {
  reasoning: string
  content: string
}

// Pull a model's chain-of-thought out of a completion message. Reasoning arrives
// one of two ways: a non-standard `reasoning_content` (or `reasoning`) field
// (DeepSeek / OGA style), or inline as a <think>...</think> block in the content.
// Either way the returned `content` is the clean, user-facing text with any
// <think> block stripped, so it's safe to feed back into the conversation.
function splitReasoning(message: ChatCompletionMessage): SplitReply {
  const rawContent = typeof message.content === 'string' ? message.content : ''
  const extra = message as { reasoning_content?: unknown; reasoning?: unknown }
  const field =
    typeof extra.reasoning_content === 'string'
      ? extra.reasoning_content
      : typeof extra.reasoning === 'string'
        ? extra.reasoning
        : ''
  if (field.trim()) {
    return { reasoning: field.trim(), content: rawContent }
  }
  const match = rawContent.match(/<think>([\s\S]*?)<\/think>/i)
  if (match) {
    return {
      reasoning: match[1].trim(),
      content: rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
    }
  }
  return { reasoning: '', content: rawContent }
}

// Return a copy of the assistant message safe to store in the model-facing
// history: the chain-of-thought is stripped (both the inline <think> block and
// any reasoning_content field) so it never re-enters the context window, while
// tool_calls and the rest of the shape are preserved.
function stripReasoningForHistory(
  message: ChatCompletionMessage,
  cleanContent: string
): ChatCompletionMessageParam {
  const copy = { ...(message as unknown as Record<string, unknown>) }
  delete copy.reasoning_content
  delete copy.reasoning
  copy.content = cleanContent
  return copy as unknown as ChatCompletionMessageParam
}

// Bounded tool-calling loop. Each user turn:
//   1. ask lemond for a completion with the current MCP tool catalogue;
//   2. if it returns tool_calls, execute each via the MCP manager, append the
//      results as `tool` messages, and loop;
//   3. otherwise emit the assistant text and finish.
// `maxSteps` caps iterations so a misbehaving model or flaky tool server can't
// spin forever.

// How to get a bigger context window out of each kind of server.
function contextAdvice(kind: ServerKind): string {
  if (kind === 'ollama') return "increase the server's context size (OLLAMA_CONTEXT_LENGTH)."
  if (kind === 'openai') return 'increase the context size the server is started with.'
  return "increase the server's context size or set LEMONADE_CONTEXT_SIZE."
}

// Extract folder path from filesystem tool results. Returns the directory
// containing the file that was created/written, or null if not detected.
function extractFolderPathFromToolResult(
  toolName: string,
  result: string
): string | null {
  // Only match actual file write operations, NOT directory operations
  const fileWriteTools = ['write_file', 'create_file', 'save_file', 'write']
  const lowerName = toolName.toLowerCase()
  if (!fileWriteTools.some((t) => lowerName.includes(t))) {
    return null
  }

  // Try to extract a file path from the result text
  // Look for patterns like "Wrote to /path/to/file.md" with file extensions
  // This regex requires an actual file extension to avoid false matches
  const pathMatch = result.match(/(?:Wrote to|File saved at|Written to|Successfully wrote to)[\s:]+([^\n]+\.[a-z0-9]+)/i)
  if (pathMatch && pathMatch[1]) {
    const filePath = pathMatch[1].trim()
    // Return the directory containing the file
    return dirname(filePath)
  }

  return null
}

// When an image-generation tool fails because the requested image model isn't
// available on the server, a weak local model tends to ruminate over the opaque
// error instead of acting (the "overthinks it and takes forever" failure). The
// Lemonade gateway auto-loads an *installed* image model, but it can't conjure a
// model that was never pulled , so `lemonade_generate_image` just errors. Turn
// that dead-end into a decisive, single next action so the model self-corrects
// in one step: list the installed models, retry with an available image model,
// or stop and tell the user to install one. Returns null when the failure isn't
// an image-model-availability problem (so ordinary errors pass through as-is).
function imageModelRecoveryHint(toolLabel: string, resultText: string): string | null {
  const isImageTool = /generate[_-]?image|text[_-]?to[_-]?image|txt2img/i.test(toolLabel)
  if (!isImageTool) return null
  // Covers both paths: a thrown call ("Tool call failed:") and a returned MCP
  // error result ("Tool error:"), which don't otherwise set ok=false.
  const failed = /^Tool (error|call failed):/i.test(resultText)
  if (!failed) return null
  const availability =
    /(not\s*found|not\s*available|unavailable|missing|unknown|no\s*such|does\s*not\s*exist|failed\s*to\s*load|could\s*not\s*(be\s*)?load)/i.test(
      resultText
    )
  if (!availability) return null
  return (
    `${resultText}\n\n` +
    'The requested image model is not available on the server, and the gateway cannot ' +
    'download one that was never installed. Take ONE of these actions now , do not deliberate ' +
    'at length or retry the same missing model:\n' +
    '1. Call lemonade_list_models to see which models are installed.\n' +
    '2. If any is an image-generation model (its id typically contains "sd", "flux", ' +
    '"stable-diffusion", or "dream"), call lemonade_generate_image again with that id in the ' +
    '`model` argument.\n' +
    '3. If none is installed, tell the user no image model is available and that they can ' +
    'install one (e.g. `lemonade-server pull <model>`), then stop.'
  )
}

// Weak local models sometimes ignore `show_napkin` and instead dump a base64
// image straight into their reply, as a Markdown image `![alt](data:image/...)`
// or a bare `data:image/...;base64,...` URL. That never renders in the chat
// transcript (and would bloat it with a giant blob), so pull every such image
// out into a Napkin artifact and return the text with the blobs removed. Any
// extracted images are surfaced on the napkin panel by the caller.
function extractInlineImages(text: string): {
  cleaned: string
  napkins: Napkin[]
} {
  const napkins: Napkin[] = []
  // Matches an optional Markdown image wrapper around a data: URL, or a bare
  // data: URL. Captures the alt text (when present), the mime subtype, and the
  // base64 payload.
  const pattern =
    /!\[([^\]]*)\]\(\s*data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+?)\s*\)|data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/gi

  let cleaned = text.replace(pattern, (_m, alt, mdMime, mdData, bareMime, bareData) => {
    const mime = (mdMime ?? bareMime) as string
    const data = ((mdData ?? bareData) as string).replace(/\s+/g, '')
    if (!data) return ''
    napkins.push({
      title: (typeof alt === 'string' && alt.trim()) || `Generated image ${napkins.length + 1}`,
      kind: 'image',
      content: data,
      mimeType: `image/${mime.toLowerCase()}`,
      alt: typeof alt === 'string' && alt.trim() ? alt.trim() : undefined
    })
    return ''
  })

  if (napkins.length > 0) {
    // Tidy up whitespace left where the blobs were removed so the reply reads
    // cleanly (e.g. no empty lines or dangling spaces).
    cleaned = cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    if (!cleaned) {
      cleaned =
        napkins.length === 1
          ? 'Here is the image , see the napkin panel.'
          : `Here are ${napkins.length} images , see the napkin panel.`
    }
  }

  return { cleaned, napkins }
}

/** Notifications for the host of a run. */
export interface RunHooks {
  /** A model call started (true) or ended (false, however it ended). While one is in
   * flight the run is working even though it emits nothing: its text and its tool
   * calls are still being written. */
  onModelCall?: (inFlight: boolean) => void
  onCheckpoint?: (history: ChatMessage[]) => void
}

// Asks the user to approve the saved plan. Resolves with the mode to carry it out
// in, or null to keep planning.
export type ApprovePlanFn = (plan: SavedPlan) => Promise<RunMode | null>

/** What the chat behind a run asks of it. A scheduled run passes none: it carries
 * on by itself and saves no plan. */
export interface SessionContext {
  /** Unset is hands-free. */
  mode?: AgentMode
  /** The chat's saved plan. Unset reads one an older version pinned in the history. */
  plan?: SavedPlan | null
  approvePlan?: ApprovePlanFn
  /** Which chat (or Pitcher) is running, asked at each tool call. */
  toolContext?: () => ChatContext
}

export interface AgentOptions {
  /** Facts about where the agent works (today's date, the platform, the folders it
   * may use), appended to the system prompt each turn. */
  environment?: () => string
  instructions?: () => string
  /** Largest tool result (characters) kept whole in the conversation. Unset picks a
   * size from the context window; 0 keeps every result whole. */
  toolResultMaxChars?: number
}

// What the model is told when the turn is wrapped up and it has nothing to say.
const FINALIZE_FALLBACK: Partial<Record<DoneReason, string>> = {
  failure_streak:
    'I stopped because my last few tool calls kept failing. Check the tool results above for the error.',
  step_limit:
    'I reached the step limit for this run before finishing. The tool results above show what was done.',
  paused: 'I have paused here. Say "continue" when you want me to carry on.',
  // Reached only when Plan first had to stop the model trying to change things.
  final: 'Nothing was changed: in Plan first mode the work starts once you approve a plan.'
}

export class Agent {
  constructor(
    private lemonade: LemonadeClient,
    private mcp: McpManager,
    private maxSteps: number,
    readonly systemPrompt: string,
    /** Fraction (0-1) of the usable context budget at which older messages are
     * summarized to free room. 0 disables auto-compaction. */
    private compactThreshold = 0.85,
    private options: AgentOptions = {}
  ) {}

  setMaxSteps(steps: number): void {
    this.maxSteps = steps
  }

  /** Pause (ms) before each retry of a transiently failed model call. */
  retryBackoffMs: number[] = [500, 1500]

  // The window and tool set the user was last warned about, so the warning shows
  // once per configuration and not on every turn.
  private toolBudgetWarnedFor = ''

  /** The system prompt as the model gets it this turn: the configured prompt plus
   * the environment it is working in. Empty when no prompt is configured. */
  currentSystemPrompt(): string {
    if (!this.systemPrompt) return ''
    let environment: string | undefined
    try {
      environment = this.options.environment?.()
    } catch (err) {
      // The facts about the environment are a help, not a requirement: the turn
      // goes on without them.
      console.warn('[agent] could not describe the environment:', err)
    }
    return [this.systemPrompt, environment, this.options.instructions?.()].filter(Boolean).join('\n\n')
  }

  // Set the turn up: the app's own prompt and plan notes are never kept in a
  // conversation, so drop any copy, repair what an interrupted turn left behind, put
  // the current prompt first and tell the model where the chat's plan stands.
  private beginTurn(
    messages: ChatCompletionMessageParam[],
    hooks?: RunHooks,
    session?: SessionContext
  ): TurnState {
    // Read before the pins are dropped: older versions kept the plan nowhere else.
    const pinned = unfinishedPlanFrom(messages)
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isBasePromptMessage(messages[i], this.systemPrompt) || isPlanMessage(messages[i])) {
        messages.splice(i, 1)
      }
    }
    sanitizeInPlace(messages)
    const prompt = this.currentSystemPrompt()
    const base: ChatCompletionMessageParam | null = prompt
      ? { role: 'system', content: prompt }
      : null
    if (base) messages.unshift(base)
    const mode = session?.mode ?? 'hands-free'
    let plan: SavedPlan | null =
      session?.plan !== undefined
        ? session.plan
        : pinned
          ? { steps: pinned, status: 'paused' }
          : null
    if (plan?.status === 'done') plan = null
    const context = notes.planContextNote(mode, plan)
    if (context) messages.push({ role: 'user', content: context })
    return {
      startedAt: Date.now(),
      stats: { steps: 0, toolCalls: 0, toolFailures: 0, modelRetries: 0, compactions: 0, durationMs: 0 },
      base,
      replyCap: this.lemonade.replyCap ?? 0,
      escalations: 0,
      cutOffCalls: 0,
      thinkingOff: false,
      repetitions: 0,
      emptyRetries: 0,
      resumeNotes: 0,
      announced: false,
      guard: new LoopGuard(),
      mode,
      plan,
      askedForPlan: false,
      messaged: false,
      replyOwed: false,
      heldCalls: 0,
      heldTurns: 0,
      approvePlan: session?.approvePlan,
      failedTurns: 0,
      failedCalls: new Map(),
      reflections: 0,
      finalizing: null,
      halt: null,
      contextSize: 0,
      promptTokens: 0,
      toolStopNoted: false,
      hooks,
      toolContext: session?.toolContext
    }
  }

  async run(
    history: ChatMessage[],
    emit: (event: AgentEvent) => void,
    approve: ApproveFn,
    signal?: AbortSignal,
    onLimit?: ContinueFn,
    askNapkin?: AskNapkinFn,
    proposePitcher?: ProposePitcherFn,
    influence?: InfluenceChannel,
    hooks?: RunHooks,
    session?: SessionContext
  ): Promise<void> {
    const messages = history as ChatCompletionMessageParam[]
    // Keep MCP schemas out of the initial prompt. Discovery returns compact names
    // and descriptions; loaded schemas are appended once and stay stable for this turn.
    const allMcpTools = this.mcp.getOpenAiTools()
    const tools = [
      DISCOVER_TOOLS_TOOL_DEF,
      LOAD_TOOLS_TOOL_DEF,
      PLAN_TOOL_DEF,
      SHOW_NAPKIN_TOOL_DEF,
      ASK_NAPKIN_TOOL_DEF
    ]
    // Only an interactive turn (proposePitcher present) may propose scheduled
    // tasks. A headless pour never gets the tool, so a scheduled task can't
    // create or steer other scheduled tasks (no privilege escalation).
    if (proposePitcher) tools.push(CREATE_PITCHER_TOOL_DEF)
    if (session?.mode === 'plan' && session.approvePlan) tools.push(START_PLAN_TOOL_DEF)

    let turn: TurnState
    try {
      turn = this.beginTurn(messages, hooks, session)
    } catch (err) {
      // The conversation could not be prepared (an unreadable history). There is no
      // turn to finish properly, but it still ends with an error and a reason.
      emit({
        type: 'error',
        message: `The conversation could not be prepared: ${err instanceof Error ? err.message : String(err)}`
      })
      emit({
        type: 'done',
        reason: 'error',
        stats: { steps: 0, toolCalls: 0, toolFailures: 0, modelRetries: 0, compactions: 0, durationMs: 0 }
      })
      return
    }
    // Every way out of the turn goes through here: the renderer gets the final
    // model-facing history (tool calls and results included, so "continue" has
    // something to continue from) and the reason the turn ended.
    const finish = (reason: DoneReason): void => {
      turn.stats.durationMs = Date.now() - turn.startedAt
      // Nothing is working on the plan any more, so it is not left as running.
      if (turn.plan?.status === 'running') {
        turn.plan = settlePlan(turn.plan)
        this.emitPlan(turn, emit)
      }
      let synced: ChatMessage[] | null = null
      try {
        synced = this.syncMessages(messages, turn, reason)
      } catch (err) {
        // Saving the history is best effort: the turn still ends with its reason.
        console.warn('[agent] could not build the history to save:', err)
      }
      if (synced) emit({ type: 'history_sync', messages: synced })
      emit({ type: 'done', reason, stats: { ...turn.stats } })
    }

    try {
      // `step` counts only turns that did real work; `update_plan`-only turns
      // are free so planning doesn't eat the work budget. `limit` starts at
      // maxSteps and is extended each time the user opts to keep going.
      let step = 0
      const maxSteps = this.maxSteps
      let limit = maxSteps
      let planOnlyStreak = 0
      // Whether the model has produced a plan this turn, and whether we've
      // already forced one , so the Option-B nudge fires at most once.
      let hasPlanned = false
      let forcedPlan = false
      // How many times we've nudged the model to finish its unfinished plan steps.
      let finishNudges = 0
      // Seed the badge with the starting prompt size (system + tools) before the
      // first model call, so it reflects reality from the outset.
      this.preloadDocumentTools(messages, tools)
      await this.emitUsage(messages, tools, emit)
      for (;;) {
        // The user asked to halt: stop before starting more work.
        if (signal?.aborted) return finish('aborted')
        // Fold in anything the user typed while the agent was working, so the
        // next model call sees the new direction. A message from the user also
        // wipes the slate for the guards that watch for repetition and failure.
        const applied = this.applyInfluences(turn.mode, messages, emit, influence)
        if (applied.length > 0) {
          this.preloadDocumentTools(messages, tools)
          finishNudges = 0
          turn.guard.reset()
          this.forgetFailures(turn)
          turn.emptyRetries = 0
          turn.replyOwed = true
          // A follow-up is a new request once the work is done; anything else may
          // change what is being done.
          turn.messaged = applied.some((item) => !item.followUp)
          turn.heldTurns = 0
        }
        // Keep long conversations inside the context window: trim old tool
        // output, then summarize older messages, before they overflow. Runs each
        // iteration so a turn that balloons via tool output is also caught.
        await this.maybeCompact(turn, messages, tools, emit, signal)
        // Pre-flight: compare the request against the model's context window so
        // we can warn the user (or block) instead of letting the server reject
        // an over-long prompt with an opaque error.
        const budget = await this.lemonade.checkBudget(messages, tools)
        turn.contextSize = budget.contextSize
        turn.promptTokens = budget.estimatedTokens
        if (budget.overflow) {
          emit({
            type: 'context_warning',
            estimatedTokens: budget.estimatedTokens,
            contextSize: budget.contextSize,
            reserve: budget.reserve,
            budget: budget.budget,
            overflow: true
          })
          emit({
            type: 'error',
            message:
              `This request needs about ${budget.estimatedTokens} tokens, but the model's ` +
              `context window is ${budget.contextSize} (usable ${budget.budget} after reserving ` +
              `${budget.reserve} for the reply). Shorten the conversation, disable some tools, ` +
              `or raise the context , ${contextAdvice(this.lemonade.serverKind)}`
          })
          return finish('overflow')
        }
        if (budget.warn) {
          emit({
            type: 'context_warning',
            estimatedTokens: budget.estimatedTokens,
            contextSize: budget.contextSize,
            reserve: budget.reserve,
            budget: budget.budget,
            overflow: false
          })
        }

        let choice: Awaited<ReturnType<LemonadeClient['chat']>>
        try {
          choice = await this.chatWithRetry(
            turn,
            messages,
            turn.finalizing ? [] : tools,
            emit,
            signal,
            influence
          )
        } catch (err) {
          // An interrupt aborted just this completion: drop its partial reply
          // and go around again so the influence is injected. A real Stop (the run
          // signal) or any other failure still ends the turn below.
          if (!signal?.aborted && influence?.consumeInterrupt()) {
            emit({ type: 'completion_interrupted' })
            continue
          }
          throw err
        }
        const message = choice.message
        // Servers that answer in one piece (and test doubles) may not say why the
        // reply ended; treat that as a normal stop.
        const finishReason = choice.finish_reason ?? 'stop'
        // A reply that was not cut off ends the model call: the next call gets its own
        // allowance of cap escalations (the raised cap itself stays for the turn).
        if (finishReason !== 'length') turn.escalations = 0
        const toolCalls = message.tool_calls ?? []
        if (toolCalls.length > 0) emit({ type: 'assistant_text_reset' })
        // Split off the chain-of-thought once, right after the completion and
        // before any branch. Emitting the final `reasoning` here finalizes the
        // live-streamed preview (collapsing its panel) for every path , including
        // the dropped forced-plan and finish-nudge turns below , so a streamed
        // thought never gets stranded open. `content` is the clean, user-facing
        // text with any <think> block stripped, reused wherever we store history.
        const { reasoning, content } = splitReasoning(message)
        if (reasoning) emit({ type: 'reasoning', text: reasoning })
        const visible = content.trim().length > 0
        // A picture the model pasted into its reply instead of using show_napkin goes
        // onto the napkin panel and is left out of what is shown and of what is kept:
        // a blob in the history would be sent back with every later request.
        const { cleaned, napkins } = extractInlineImages(content)
        const liftImages = (): void => {
          for (const napkin of napkins) emit({ type: 'napkin_show', napkin })
        }
        // The empty-reply allowance is for replies in a row: a model that recovered
        // starts over, and the notes allowance still bounds the turn.
        if (visible || toolCalls.length > 0) turn.emptyRetries = 0

        // The turn has to end and the model was asked for a report instead of more
        // work. Take whatever it said (ignoring any stray tool calls) as the end.
        if (turn.finalizing) {
          const reason = turn.finalizing
          if (!visible && reason === 'empty_reply') {
            emit({
              type: 'error',
              message:
                `The model returned an empty reply (finish reason: ${finishReason}) even after ` +
                'being asked again, so the turn was stopped.'
            })
            return finish('empty_reply')
          }
          const text = visible ? cleaned.trim() : (FINALIZE_FALLBACK[reason] ?? '')
          if (text) {
            if (visible) liftImages()
            messages.push({ role: 'assistant', content: text })
            emit({ type: 'assistant_text', text })
          }
          return finish(reason === 'empty_reply' ? 'final' : reason)
        }

        // No tool calls: the model thinks it is done, or has nothing to say.
        if (toolCalls.length === 0) {
          // The reply ran into the output limit. Raise the limit and ask again; when
          // there is no room left, keep what was written and say it was cut short.
          if (finishReason === 'length') {
            if (this.raiseCap(turn, emit)) {
              turn.stats.modelRetries++
              continue
            }
            if (visible) {
              const text = `${cleaned.trim()}\n\n_(The reply was cut off at the output limit.)_`
              liftImages()
              messages.push({ role: 'assistant', content: text })
              emit({ type: 'assistant_text', text })
              return finish('length')
            }
          }

          // An empty reply is not an answer. Ask again, then without thinking, then
          // ask for a report with tools off, and only then give up. Nothing empty
          // is ever added to the conversation or shown.
          if (!visible) {
            turn.emptyRetries++
            turn.stats.modelRetries++
            if (turn.emptyRetries <= MAX_EMPTY_RETRIES && turn.resumeNotes < MAX_RESUME_NOTES) {
              if (turn.emptyRetries >= 2) {
                turn.thinkingOff = true
                this.raiseCap(turn, emit)
              }
              turn.resumeNotes++
              // A reply that ended as a request for a tool call but carried none.
              const toolStop = !reasoning && finishReason === 'tool_calls'
              messages.push({
                role: 'user',
                content: notes.resumeEmptyNote({
                  reasoningOnly: !!reasoning,
                  toolStop,
                  unfinishedSteps: this.openSteps(turn)
                })
              })
              emit({
                type: 'agent_retry',
                attempt: turn.emptyRetries + 1,
                max: MAX_EMPTY_RETRIES + 1,
                reason: reasoning
                  ? 'The model answered with reasoning only.'
                  : toolStop
                    ? 'The model asked for a tool call but sent none.'
                    : 'The model returned an empty reply.'
              })
              continue
            }
            turn.finalizing = 'empty_reply'
            turn.thinkingOff = true
            messages.push({ role: 'user', content: notes.finalizeNote() })
            continue
          }

          // The reply ended as a request for a tool call but holds none (the server could
          // not read the call, or the model lost it). What it said is shown, and it is
          // asked once to send the call or to finish.
          if (
            finishReason === 'tool_calls' &&
            !turn.toolStopNoted &&
            turn.resumeNotes < MAX_RESUME_NOTES &&
            !influence?.hasPending()
          ) {
            turn.toolStopNoted = true
            turn.resumeNotes++
            turn.stats.modelRetries++
            liftImages()
            messages.push(stripReasoningForHistory(message, cleaned))
            emit({ type: 'assistant_text', text: cleaned.trim() })
            messages.push({
              role: 'user',
              content: notes.resumeEmptyNote({ toolStop: true, unfinishedSteps: this.openSteps(turn) })
            })
            emit({
              type: 'agent_retry',
              attempt: 2,
              max: MAX_EMPTY_RETRIES + 1,
              reason: 'The model asked for a tool call but sent none.'
            })
            continue
          }

          // A reply to a message the user sent mid-turn is always shown and kept: it
          // is what they are waiting for, whatever is left to do.
          const owed = turn.replyOwed
          // Check in: once that reply is given, what is left waits for the user.
          const waits = turn.mode === 'check-in' && turn.messaged

          // If the model is trying to stop while the running plan still has unfinished
          // steps (often after a mid-task compaction muddled its state), nudge it
          // to keep going instead of ending.
          const unfinished = this.openSteps(turn)
          const nudge =
            unfinished.length > 0 &&
            finishNudges < MAX_PLAN_FINISH_NUDGES &&
            turn.resumeNotes < MAX_RESUME_NOTES &&
            !influence?.hasPending()
          if (nudge && !owed) {
            finishNudges++
            turn.resumeNotes++
            messages.push({ role: 'user', content: notes.planUnfinishedNote(unfinished) })
            continue
          }

          // Plan first ends with a saved plan: a task answered in words gets one ask.
          if (
            this.lacksPlan(turn, cleaned, step) &&
            turn.resumeNotes < MAX_RESUME_NOTES &&
            !influence?.hasPending()
          ) {
            turn.askedForPlan = true
            turn.replyOwed = false
            turn.resumeNotes++
            liftImages()
            messages.push(stripReasoningForHistory(message, cleaned))
            emit({ type: 'assistant_text', text: cleaned.trim() })
            messages.push({ role: 'user', content: notes.savePlanNote() })
            continue
          }

          // A turn that already did work should not end on "I will now ...": show
          // the announcement, then ask for the action (once per turn).
          if (
            turn.mode !== 'plan' &&
            !waits &&
            !turn.announced &&
            step > 0 &&
            turn.resumeNotes < MAX_RESUME_NOTES &&
            !influence?.hasPending() &&
            looksLikeUnfinishedAnnouncement(cleaned)
          ) {
            turn.announced = true
            turn.replyOwed = false
            turn.resumeNotes++
            liftImages()
            messages.push(stripReasoningForHistory(message, cleaned))
            emit({ type: 'assistant_text', text: cleaned.trim() })
            messages.push({ role: 'user', content: notes.announceNote() })
            continue
          }

          messages.push(stripReasoningForHistory(message, cleaned))
          liftImages()
          // The user sent an influence while this answer was being written: show the
          // answer, but keep the turn going so the influence gets acted on.
          if (influence?.hasPending()) {
            if (cleaned.trim()) emit({ type: 'assistant_text', text: cleaned })
            continue
          }
          emit({ type: 'assistant_text', text: cleaned })
          turn.replyOwed = false
          if (nudge) {
            finishNudges++
            turn.resumeNotes++
            messages.push({ role: 'user', content: notes.planUnfinishedNote(unfinished) })
            continue
          }
          if (waits && (turn.heldCalls > 0 || this.unfinishedSteps(turn).length > 0)) {
            return finish('paused')
          }
          // Everything is finished: only now do messages queued "after done" run.
          if (!signal?.aborted && influence?.hasFollowUp()) {
            influence.promoteFollowUps()
            continue
          }
          return finish('final')
        }

        // The reply ended at the output limit while a tool call was being written:
        // the call is incomplete, so nothing may run, not even the calls before it.
        // Ask again with room to finish, or with a request for smaller calls.
        if (finishReason === 'length' && toolCalls.some((c) => !this.callIsComplete(c))) {
          turn.stats.modelRetries++
          if (this.raiseCap(turn, emit)) continue
          if (++turn.cutOffCalls > MAX_CUT_OFF_CALLS) {
            emit({
              type: 'error',
              message:
                'The model kept hitting the output limit in the middle of a tool call. Raise the ' +
                'reply limit, or ask for the work in smaller pieces.'
            })
            return finish('length')
          }
          messages.push({ role: 'user', content: notes.cutOffCallNote() })
          continue
        }

        const realCalls = toolCalls.filter(
          (c) => c.type === 'function' && !BUILTIN_TOOLS.has(c.function.name)
        )
        const wantsRealWork = realCalls.length > 0

        // Option B: force a single planning round-trip when the model is clearly
        // doing multi-step work but hasn't planned. Two triggers cover both
        // model styles: (a) it has already done FORCE_PLAN_AFTER work turns
        // (one-tool-per-turn models), or (b) this single completion batches 2+
        // tool calls (models that request everything at once). A genuinely
        // single-step task never hits either, so trivial requests stay
        // plan-free. Only calls that change things count, so a question that
        // needs looking up is left alone until the look-ups go on for a while.
        // A chat that has a plan is never forced, nor is a turn whose changes are
        // held or that still owes a reply to a mid-task message, nor a reply that is
        // expensive to generate again. We drop this un-planned turn , it was never
        // pushed, so no orphaned tool_calls , and re-ask with a nudge so the model
        // plans first.
        const changing = realCalls.filter(
          (c) => c.type === 'function' && !this.isReadOnly(c.function.name)
        ).length
        const argChars = realCalls.reduce(
          (sum, c) => sum + (c.type === 'function' ? c.function.arguments.length : 0),
          0
        )
        if (
          wantsRealWork &&
          argChars <= FORCE_PLAN_MAX_ARG_CHARS &&
          !hasPlanned &&
          !forcedPlan &&
          !turn.plan &&
          !this.holdsChanges(turn) &&
          !(turn.replyOwed && turn.messaged) &&
          (changing >= 2 ||
            (changing > 0 && step >= FORCE_PLAN_AFTER) ||
            step >= FORCE_PLAN_AFTER_LOOKUPS)
        ) {
          forcedPlan = true
          messages.push({ role: 'user', content: notes.forcePlanNote() })
          continue
        }

        // Record the assistant turn verbatim so tool results can reference its
        // tool_call ids on the next iteration. The chain-of-thought (if any) was
        // already surfaced above; it's stripped from the stored message so it
        // never re-enters the model-facing context. So is any inline picture: the
        // text next to a tool call is not shown, and a blob must not be kept.
        messages.push(stripReasoningForHistory(message, cleaned))
        // The exception: after a message from the user, that text is the reply to
        // them. The reply stays owed until one arrives on its own, so a "let me
        // check" here does not cost them the answer that follows.
        if (turn.replyOwed && cleaned.trim()) {
          liftImages()
          emit({ type: 'assistant_text', text: cleaned.trim() })
        }

        // Execute every requested call. A turn "did real work" if it invoked at
        // least one non-planning tool; a plan-only turn stays free. Once a call
        // ends the turn (a repeat stop, a Stop) the rest of the batch is not run,
        // but each still gets a result so no tool call is left unanswered.
        let didRealWork = false
        const heldBefore = turn.heldCalls
        const outcome: ToolOutcome = { ok: 0, failed: 0, calls: [] }
        for (const call of toolCalls) {
          if (turn.halt || signal?.aborted) {
            this.skipCall(call, messages)
            continue
          }
          const held = turn.heldCalls
          await this.executeCall(
            call,
            messages,
            tools,
            allMcpTools,
            emit,
            approve,
            askNapkin,
            proposePitcher,
            outcome,
            turn,
            signal
          )
          if (hooks?.onCheckpoint) hooks.onCheckpoint(this.syncMessages(messages, turn, 'interrupted'))
          if (call.type === 'function') {
            if (call.function.name === PLAN_TOOL) hasPlanned = true
            if (
              turn.heldCalls === held &&
              ![PLAN_TOOL, START_PLAN_TOOL, DISCOVER_TOOLS, LOAD_TOOLS].includes(call.function.name)
            ) {
              didRealWork = true
            }
          }
        }
        if (turn.halt) {
          // The end notice tells the user why; the detail is for the log.
          console.warn(`[agent] turn stopped (${turn.halt.reason}): ${turn.halt.detail}`)
          return finish(turn.halt.reason)
        }
        if (signal?.aborted) return finish('aborted')

        // A turn where every real tool call failed counts toward the streak; any
        // success clears it. Three in a row get a reminder to follow the user's own
        // rules for what to do when something cannot be done (tools stay on); only
        // when failures go on, or one error keeps coming back, is the turn wrapped
        // up with a report (the next completion is sent without tools).
        this.applyFailurePolicy(turn, outcome, messages)
        // The prompt grew by this turn's tool calls/results , refresh the badge.
        await this.emitUsage(messages, tools, emit)

        if (didRealWork) {
          step++
          turn.stats.steps = step
          planOnlyStreak = 0
        } else if (turn.heldCalls > heldBefore) {
          // Nothing ran because changes are held back. A model that keeps trying is
          // told to reply instead.
          if (++turn.heldTurns >= MAX_HELD_TURNS) {
            turn.finalizing = turn.mode === 'plan' ? 'final' : 'paused'
            messages.push({ role: 'user', content: notes.heldStopNote() })
          }
          continue
        } else {
          // Free plan-only turn , but guard against a model that loops forever
          // revising its plan without ever acting on it.
          if (++planOnlyStreak >= MAX_PLAN_ONLY_STREAK) {
            emit({
              type: 'error',
              message:
                'The agent kept updating its plan without making progress, so it was stopped.'
            })
            return finish('error')
          }
          continue
        }

        // Budget exhausted without a final answer. Ask the user whether to keep
        // going (each yes grants another budget). Without anyone to ask (a scheduled
        // run) the model gets one more call, with tools off, to report its progress.
        if (step >= limit && !turn.finalizing) {
          const keepGoing = onLimit ? await onLimit(limit) : false
          // A Stop declines the question; it is not an answer to it.
          if (signal?.aborted) return finish('aborted')
          if (!keepGoing) {
            if (onLimit) return finish('step_limit')
            turn.finalizing = 'step_limit'
            messages.push({ role: 'user', content: notes.stepBudgetNote() })
            continue
          }
          limit += maxSteps
        }
      }
    } catch (err) {
      // A user-triggered halt surfaces as an abort; end quietly rather than
      // reporting it as a failure.
      if (signal?.aborted) return finish('aborted')
      // A turn that ends for a reason of its own (the model kept repeating itself).
      if (err instanceof TurnHalt) {
        console.warn(`[agent] turn stopped (${err.reason}): ${err.message}`)
        return finish(err.reason)
      }
      emit({ type: 'error', message: err instanceof Error ? err.message : String(err) })
      finish('error')
    }
  }

  // Whether calls that change things are held back: always in Plan first, and in
  // Check in once the user has said something mid-turn.
  private holdsChanges(turn: TurnState): boolean {
    return turn.mode === 'plan' || (turn.mode === 'check-in' && turn.messaged)
  }

  private isReadOnly(tool: string): boolean {
    return this.mcp.isReadOnlyTool?.(tool) ?? false
  }

  // Titles of the steps of the running plan that are not finished.
  private unfinishedSteps(turn: TurnState): string[] {
    if (turn.plan?.status !== 'running') return []
    return turn.plan.steps.filter((s) => s.status !== 'completed').map((s) => s.title)
  }

  // The unfinished steps the model should be pushed to do now.
  private openSteps(turn: TurnState): string[] {
    return this.holdsChanges(turn) ? [] : this.unfinishedSteps(turn)
  }

  // Plan first, there is no plan, and the reply about to end the turn looks like one
  // for a task rather than a question.
  private lacksPlan(turn: TurnState, reply: string, step: number): boolean {
    if (turn.mode !== 'plan' || turn.plan || turn.askedForPlan) return false
    return (
      turn.heldCalls > 0 ||
      (turn.replyOwed && step > 0) ||
      looksLikeUnfinishedAnnouncement(reply)
    )
  }

  private emitPlan(turn: TurnState, emit: (event: AgentEvent) => void): void {
    const plan = turn.plan
    emit(
      plan
        ? {
            type: 'plan_updated',
            steps: plan.steps,
            status: plan.status,
            ...(plan.summary ? { summary: plan.summary } : {})
          }
        : { type: 'plan_updated', steps: [] }
    )
  }

  // Take the plan the model sent. Sending a paused plan back unchanged is not
  // carrying on with it.
  private updatePlan(turn: TurnState, args: Record<string, unknown>): string {
    const steps = this.normalizePlan(args)
    if (steps.length === 0) {
      turn.plan = null
      return 'Plan cleared.'
    }
    const summary =
      typeof args.summary === 'string' && args.summary.trim()
        ? args.summary.trim().slice(0, 500)
        : turn.plan?.summary
    const unchanged =
      turn.plan?.status === 'paused' && stableStringify(turn.plan.steps) === stableStringify(steps)
    turn.plan = {
      steps,
      ...(summary ? { summary } : {}),
      status: !hasUnfinishedSteps(steps)
        ? 'done'
        : turn.mode === 'plan'
          ? 'draft'
          : unchanged
            ? 'paused'
            : 'running'
    }
    if (turn.mode === 'plan') {
      return (
        `Plan saved for the user to approve (${steps.length} steps). Do not carry it out: say ` +
        'briefly what it does and stop.'
      )
    }
    if (this.holdsChanges(turn)) {
      return `Plan updated (${steps.length} steps). Changes wait until the user says to continue: reply to them now.`
    }
    if (unchanged) return 'The plan is unchanged and still paused.'
    return `Plan updated (${steps.length} steps). Continue working through it.`
  }

  // A call that changes things while changes are held back: not run, not asked about.
  private holdCall(
    call: ChatCompletionMessageToolCall,
    messages: ChatCompletionMessageParam[],
    emit: (event: AgentEvent) => void,
    turn: TurnState,
    name: string
  ): void {
    turn.heldCalls++
    const [server, ...rest] = name.split('__')
    const result: Extract<AgentEvent, { type: 'tool_result' }> = {
      type: 'tool_result',
      server: rest.length > 0 ? server : 'lemonade-stand',
      tool: rest.join('__') || name,
      ok: false,
      args: call.type === 'function' ? call.function.arguments : undefined,
      preview:
        turn.mode === 'plan'
          ? 'Not run: Plan first changes nothing until you approve a plan.'
          : 'Not run: waiting for you to say continue.'
    }
    turn.stats.receipt = recordTurnReceipt(turn.stats.receipt, result)
    emit(result)
    messages.push({ role: 'tool', tool_call_id: call.id, content: notes.heldCallResult(turn.mode) })
  }

  // The model's own failure to act on what failed: count turns where every real
  // call failed, remind it of the user's rules, and wrap up if it is stuck. Failing
  // on a new item each time is not stuck; failing on the same call again and again is.
  private applyFailurePolicy(
    turn: TurnState,
    outcome: ToolOutcome,
    messages: ChatCompletionMessageParam[]
  ): void {
    if (outcome.ok > 0) {
      this.forgetFailures(turn)
      return
    }
    if (outcome.failed === 0) return
    turn.failedTurns++
    let stuck = false
    for (const call of outcome.calls) {
      const failures = (turn.failedCalls.get(call) ?? 0) + 1
      turn.failedCalls.set(call, failures)
      if (failures >= WRAP_UP_AT_SAME_CALL) stuck = true
    }
    if (stuck) {
      messages.push({ role: 'user', content: notes.wrapUpNote() })
      turn.finalizing = 'failure_streak'
    } else if (
      turn.failedTurns % REFLECT_AT_FAILED_TURNS === 0 &&
      turn.reflections < MAX_REFLECTIONS
    ) {
      turn.reflections++
      messages.push({ role: 'user', content: notes.reflectNote() })
    }
  }

  // A success, or a message from the user, starts the count of failures over.
  private forgetFailures(turn: TurnState): void {
    turn.failedTurns = 0
    turn.failedCalls.clear()
    turn.reflections = 0
  }

  // Give a tool call that will not run a result anyway: every call needs one.
  private skipCall(call: ChatCompletionMessageToolCall, messages: ChatCompletionMessageParam[]): void {
    messages.push({
      role: 'tool',
      tool_call_id: call.id,
      content: notes.notExecutedResult()
    })
  }

  // Whether a tool call in a reply that was cut off at the output limit is whole. Its
  // arguments have to be a complete JSON document. Empty arguments only count for a
  // tool that takes none: for any other the model may have been cut off before it
  // wrote them, and running the call on guessed arguments is worse than asking again.
  private callIsComplete(call: ChatCompletionMessageToolCall): boolean {
    if (call.type !== 'function') return true
    const raw = call.function.arguments?.trim() ?? ''
    if (!raw) return this.takesNoArguments(call.function.name)
    try {
      JSON.parse(raw)
      return true
    } catch {
      return false
    }
  }

  private takesNoArguments(name: string): boolean {
    if (BUILTIN_TOOLS.has(name)) return false
    const schema = this.mcp.getToolSchema?.(name) as { properties?: Record<string, unknown> } | undefined
    return !!schema && Object.keys(schema.properties ?? {}).length === 0
  }

  // Raise the reply cap for the rest of this turn after a reply was cut off by it:
  // double it, up to half the context window and what the prompt leaves free.
  // False when there is no cap to raise or no room to raise it into.
  private raiseCap(turn: TurnState, emit: (event: AgentEvent) => void): boolean {
    if (turn.replyCap <= 0 || turn.escalations >= MAX_CAP_ESCALATIONS) return false
    const window = turn.contextSize > 0 ? turn.contextSize : MAX_REPLY_CAP * 2
    const room = window - turn.promptTokens - 256
    const ceiling = Math.min(MAX_REPLY_CAP, Math.floor(window / 2), room)
    const next = Math.min(turn.replyCap * 2, ceiling)
    if (next <= turn.replyCap) return false
    turn.replyCap = next
    turn.escalations++
    emit({
      type: 'agent_notice',
      text: `The reply hit the output limit, so the limit was raised to ${next.toLocaleString()} tokens for this turn.`
    })
    return true
  }

  // The conversation as it is saved: without the app's own prompt and plan notes,
  // structurally valid, with old tool output trimmed, and a note when the turn
  // stopped between a tool call and its answer. The plan is saved apart from it.
  private syncMessages(
    messages: ChatCompletionMessageParam[],
    turn: TurnState,
    reason: DoneReason
  ): ChatMessage[] {
    const live = messages.filter(
      (m) => m !== turn.base && !isBasePromptMessage(m, this.systemPrompt) && !isPlanMessage(m)
    )
    const kept = trimForStorage(sanitizeHistory(live).messages)
    if (reason !== 'final' && kept.at(-1)?.role === 'tool') {
      kept.push({ role: 'user', content: notes.interruptionNote(reason) })
    }
    return kept as unknown as ChatMessage[]
  }

  // What compaction needs from the model client. Summarizing is a model call too, and
  // can take minutes on a long conversation, so a host watching the run is told.
  private compactionDeps(hooks?: RunHooks): CompactionDeps {
    return {
      summarize: async (m, prior, signal) => {
        hooks?.onModelCall?.(true)
        try {
          return await this.lemonade.summarize(m, prior, signal)
        } finally {
          hooks?.onModelCall?.(false)
        }
      }
    }
  }

  // What a request spends on things that are not messages (the tool definitions), so
  // compaction sizes what it keeps from the room that is really left.
  private overheadTokens(messages: ChatCompletionMessageParam[], estimatedTokens: number): number {
    return Math.max(0, estimatedTokens - messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0))
  }

  // The messages as the renderer should store them: the app's own prompt left out.
  private publishable(messages: ChatCompletionMessageParam[], turn: TurnState): ChatMessage[] {
    return messages.filter((m) => m !== turn.base) as unknown as ChatMessage[]
  }

  // Only a plan being worked on is worth pinning over a fold: the pin tells the
  // model to finish it.
  private planToPin(turn: TurnState): PlanStep[] | undefined {
    return turn.plan?.status === 'running' ? turn.plan.steps : undefined
  }

  /**
   * Keep the request inside the context window, cheapest step first. Old tool output
   * is trimmed from 30% of the budget and the oldest cleared from 50% (see
   * pruneToolResults): no model call, and the model keeps its recent results. Only
   * when the request is still past the compaction threshold are older messages
   * folded into a summary. The plan is pinned so it survives, and so do the user's
   * recipes (see compaction.ts). A threshold of 0 turns all of this off.
   */
  private async maybeCompact(
    turn: TurnState,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    emit: (event: AgentEvent) => void,
    signal?: AbortSignal
  ): Promise<void> {
    if (this.compactThreshold <= 0) return
    let budget = await this.lemonade.checkBudget(messages, tools)

    const pruned = pruneToolResults(messages, {
      budgetTokens: budget.budget,
      usedTokens: budget.estimatedTokens
    })
    if (pruned.softTrimmed + pruned.cleared > 0) {
      budget = await this.lemonade.checkBudget(messages, tools)
    }

    const limit = budget.budget * this.compactThreshold
    if (budget.estimatedTokens <= limit) return

    // A second, harsher pass when the first fold was not enough.
    for (const aggressive of [false, true]) {
      const folded = await compactConversation(messages, this.compactionDeps(turn.hooks), {
        budgetTokens: budget.budget,
        overheadTokens: this.overheadTokens(messages, budget.estimatedTokens),
        plan: this.planToPin(turn),
        signal,
        aggressive
      })
      if (!folded) break
      turn.stats.compactions++
      emit({ type: 'history_compacted', messages: this.publishable(messages, turn) })
      budget = await this.lemonade.checkBudget(messages, tools)
      if (budget.estimatedTokens <= limit) return
    }

    // Folding keeps the newest tool results whole. If one of them is what doesn't
    // fit, cut it down: refusing the request would refuse every later one too.
    while (budget.overflow) {
      let largest: { content: string } | undefined
      for (const m of messages) {
        if (m.role !== 'tool' || typeof m.content !== 'string') continue
        if (m.content.length > (largest?.content.length ?? MIN_SHRUNK_RESULT_CHARS)) {
          largest = m as { content: string }
        }
      }
      if (!largest) return
      largest.content = boundToolResult(largest.content, Math.floor(largest.content.length * 0.7)).text
      budget = await this.lemonade.checkBudget(messages, tools)
    }
  }

  /**
   * Make room after the server refused the prompt as too long: the estimate was
   * too low, so clear old tool output outright and fold with a smaller verbatim
   * tail. True when something changed and a retry is worth sending.
   */
  private async makeRoomAfterOverflow(
    turn: TurnState,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    emit: (event: AgentEvent) => void,
    signal?: AbortSignal
  ): Promise<boolean> {
    const budget = await this.lemonade.checkBudget(messages, tools)
    const pruned = pruneToolResults(messages, {
      budgetTokens: budget.budget,
      usedTokens: budget.estimatedTokens,
      force: true
    })
    const folded = await compactConversation(messages, this.compactionDeps(turn.hooks), {
      budgetTokens: budget.budget,
      overheadTokens: this.overheadTokens(messages, budget.estimatedTokens),
      plan: this.planToPin(turn),
      signal,
      force: true,
      aggressive: true
    })
    if (folded) {
      turn.stats.compactions++
      emit({ type: 'history_compacted', messages: this.publishable(messages, turn) })
    }
    return folded || pruned.softTrimmed + pruned.cleared > 0
  }

  /**
   * A chat completion that survives recoverable failures:
   *  - a reply cut off in the middle of a tool call is asked again with a larger
   *    reply cap (see raiseCap), without costing an attempt;
   *  - a parse failure (the server rejecting the model's malformed tool-call JSON)
   *    is retried straight away with a corrective note so the model changes how it
   *    calls the tool;
   *  - a reply that started repeating itself is retried once with a note (and
   *    without thinking when the thinking looped), then the turn ends;
   *  - a transient server/connection error, or a stalled request, is retried after
   *    a short backoff.
   * After MAX_MODEL_ATTEMPTS the error is raised with a summary for the user.
   * Aborts, interrupts and non-recoverable errors propagate immediately.
   */
  private async chatWithRetry(
    turn: TurnState,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    emit: (event: AgentEvent) => void,
    signal: AbortSignal | undefined,
    influence?: InfluenceChannel
  ): ReturnType<LemonadeClient['chat']> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.chatWithOverflowRetry(turn, messages, tools, emit, signal, influence)
      } catch (err) {
        const kind = signal?.aborted ? null : classifyModelFailure(err)
        const detail = err instanceof Error ? err.message : String(err)
        if (!kind) throw err

        if (kind === 'truncated' && this.raiseCap(turn, emit)) {
          turn.stats.modelRetries++
          attempt--
          continue
        }
        if (kind === 'repetition') {
          if (turn.repetitions++ >= 1) throw new TurnHalt('repetition', detail)
          if (err instanceof RepetitionError && err.source === 'reasoning') turn.thinkingOff = true
          turn.stats.modelRetries++
          emit({
            type: 'agent_retry',
            attempt: 2,
            max: 2,
            reason: 'The model started repeating itself.'
          })
          messages.push({ role: 'user', content: notes.repetitionRetryNote() })
          attempt--
          continue
        }

        if (attempt >= MAX_MODEL_ATTEMPTS) {
          throw new Error(
            `The model call failed ${MAX_MODEL_ATTEMPTS} times in a row, so the agent stopped. ` +
              `Last error: ${detail}`
          )
        }
        console.warn(`[agent] model call failed (attempt ${attempt}): ${detail}`)
        turn.stats.modelRetries++
        emit({
          type: 'agent_retry',
          attempt: attempt + 1,
          max: MAX_MODEL_ATTEMPTS,
          reason:
            kind === 'parse'
              ? 'The model sent a tool call the server could not parse.'
              : kind === 'truncated'
                ? "The model's reply was cut off in the middle of a tool call."
                : err instanceof StallError
                  ? 'The model stopped responding.'
                  : 'The model call failed.'
        })
        if (kind === 'parse' || kind === 'truncated') {
          messages.push({
            role: 'user',
            content: kind === 'parse' ? notes.parseFailureNote() : notes.cutOffCallNote()
          })
        } else {
          const wait = this.retryBackoffMs[attempt - 1] ?? this.retryBackoffMs.at(-1) ?? 0
          await new Promise<void>((resolve) => {
            const done = (): void => {
              clearTimeout(timer)
              signal?.removeEventListener('abort', done)
              resolve()
            }
            const timer = setTimeout(done, wait)
            signal?.addEventListener('abort', done, { once: true })
          })
          if (signal?.aborted) throw err
        }
      }
    }
  }

  /**
   * One chat completion that survives the server rejecting an over-long prompt.
   * The token estimate is approximate, so a request can pass the pre-flight check
   * and still be refused ("request (N tokens) exceeds the available context size").
   * On that error, make room (clear old tool output, fold older messages) and retry
   * once. If there is nothing safe to change, or the retry fails too, the error
   * propagates.
   */
  private async chatWithOverflowRetry(
    turn: TurnState,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    emit: (event: AgentEvent) => void,
    signal: AbortSignal | undefined,
    influence?: InfluenceChannel
  ): ReturnType<LemonadeClient['chat']> {
    // Each completion gets its own controller so an interrupt can abort just
    // this call without ending the turn.
    const send = async (): ReturnType<LemonadeClient['chat']> => {
      const controller = new AbortController()
      influence?.bindCompletion(controller)
      const callSignal = !influence
        ? signal
        : signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal
      try {
        turn.hooks?.onModelCall?.(true)
        emit({ type: 'assistant_text_reset' })
        return await this.lemonade.chat(
          messages,
          tools,
          callSignal,
          (delta) => emit({ type: 'reasoning_delta', text: delta }),
          // The reply cap and the thinking switch of this turn only: raised after a
          // cut-off reply, off for a retry, without touching the shared settings.
          {
            maxTokens: turn.replyCap,
            enableThinking: turn.thinkingOff ? false : undefined,
            onTextDelta: (text) => emit({ type: 'assistant_text_delta', text })
          }
        )
      } finally {
        influence?.bindCompletion(null)
        turn.hooks?.onModelCall?.(false)
      }
    }
    try {
      return await send()
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      if (signal?.aborted || !parseContextOverflow(text)) throw err
      if (!(await this.makeRoomAfterOverflow(turn, messages, tools, emit, signal))) throw err
      return send()
    }
  }

  /**
   * Word and Excel work starts with the Documents tools for it loaded, since small
   * models often miss them when they have to discover them first.
   */
  private preloadDocumentTools(messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[]): void {
    if (!this.mcp.documentTools) return
    const talk = messages
      .filter((m) => m.role === 'user')
      .slice(-3)
      .map((m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => ('text' in p ? p.text : '')).join(' ')))
    // Files named in earlier calls count too, so a follow-up starts ready.
    const used = messages.flatMap((m) =>
      m.role === 'assistant' ? (m.tool_calls ?? []).map((c) => (c.type === 'function' ? c.function.arguments : '')) : []
    )
    const text = [...talk, ...used].join('\n')
    const kinds = (Object.keys(OFFICE_TALK) as OfficeKind[]).filter((kind) => OFFICE_TALK[kind].test(text))
    if (kinds.length === 0) return
    const nameOf = (tool: ChatCompletionTool): string => (tool.type === 'function' ? tool.function.name : '')
    const loaded = new Set(tools.map(nameOf))
    tools.push(...this.mcp.documentTools(kinds).filter((tool) => !loaded.has(nameOf(tool))))
  }

  /**
   * Inject queued influences as user messages. Returns the ones applied.
   * Safe at the top of an iteration: every earlier tool call already has its
   * result, so the new user message never splits a tool_calls/tool pair.
   */
  private applyInfluences(
    mode: AgentMode,
    messages: ChatCompletionMessageParam[],
    emit: (event: AgentEvent) => void,
    influence?: InfluenceChannel
  ): InfluenceItem[] {
    const items = influence?.drain() ?? []
    for (const item of items) {
      messages.push({
        role: 'user',
        content: item.followUp ? item.content : wrapInfluence(item.content, mode)
      } as ChatCompletionMessageParam)
      emit({ type: 'influence_applied', id: item.id })
    }
    return items
  }

  /**
   * Fold older messages regardless of the budget threshold, for the UI's manual
   * "Compact Conversation" button. Returns the new model-facing history when it
   * summarized, or null when there was nothing safe to fold (so the caller can
   * leave the conversation untouched).
   */
  async compact(history: ChatMessage[], signal?: AbortSignal): Promise<ChatMessage[] | null> {
    // A conversation saved by an older version may carry a copy of the app's own
    // prompt; it is injected fresh each turn, so it is not kept here.
    const messages = (history.slice() as ChatCompletionMessageParam[]).filter(
      (m) => !isBasePromptMessage(m, this.systemPrompt)
    )
    sanitizeInPlace(messages)
    const budget = await this.lemonade.checkBudget(messages, this.mcp.getOpenAiTools())
    const plan = unfinishedPlanFrom(messages) ?? undefined
    const changed = await compactConversation(messages, this.compactionDeps(), {
      budgetTokens: budget.budget,
      overheadTokens: this.overheadTokens(messages, budget.estimatedTokens),
      plan,
      signal,
      force: true
    })
    return changed ? (messages as unknown as ChatMessage[]) : null
  }

  /**
   * Emit the live per-category context usage for the current in-flight prompt so
   * the renderer's usage badge reflects the real size , tool calls and results
   * included , instead of just the committed chat history. Best-effort: a failed
   * estimate just skips this tick's update.
   */
  private async emitUsage(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    emit: (event: AgentEvent) => void
  ): Promise<void> {
    try {
      const breakdown = await this.lemonade.contextBreakdown(
        messages,
        tools,
        this.currentSystemPrompt()
      )
      emit({ type: 'context_usage', breakdown })
      this.warnIfToolsCrowdTheWindow(breakdown, tools.length, emit)
    } catch {
      // Non-fatal: the badge simply won't update on this iteration.
    }
  }

  // A window that the prompt and the tool definitions already fill leaves no room to
  // work: every turn then folds, re-reads and stops early. Say so once per window and
  // tool set, with the two ways out.
  private warnIfToolsCrowdTheWindow(
    breakdown: ContextBreakdown,
    toolCount: number,
    emit: (event: AgentEvent) => void
  ): void {
    const window = breakdown.contextSize
    const toolTokens = breakdown.categories?.toolDefinitions
    if (!(window > 0) || typeof toolTokens !== 'number') return
    const fixed = toolTokens + Math.ceil(this.currentSystemPrompt().length / 4)
    if (fixed <= window * TOOL_BUDGET_WARN_SHARE) return
    const key = `${window}:${toolCount}`
    if (this.toolBudgetWarnedFor === key) return
    this.toolBudgetWarnedFor = key
    emit({
      type: 'agent_notice',
      text:
        `The system prompt and tool definitions take about ${Math.round((fixed / window) * 100)}% of ` +
        `the model's ${window.toLocaleString()}-token context window, which leaves little room for the ` +
        'conversation and makes long tasks fold or stop early. ' +
        (this.lemonade.serverKind === 'ollama' || this.lemonade.serverKind === 'openai'
          ? 'Raise the context size on the server'
          : 'Raise the context size from the status bar') +
        ', or disable tool servers you do not need in the Pantry.'
    })
  }

  /**
   * Coerce the model's `update_plan` arguments into a clean PlanStep[]. Tolerant
   * of a weak model's rough output: drops non-object/empty steps, trims titles,
   * and defaults an unknown status to 'pending' so the UI always gets valid data.
   */
  private normalizePlan(args: Record<string, unknown>): PlanStep[] {
    const raw = Array.isArray(args.steps) ? args.steps : []
    const steps: PlanStep[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const title = typeof rec.title === 'string' ? rec.title.trim() : ''
      if (!title) continue
      const status =
        rec.status === 'in-progress' || rec.status === 'completed' ? rec.status : 'pending'
      steps.push({ title, status })
    }
    return steps
  }

  /**
   * Coerce the model's `show_napkin` arguments into a clean Napkin, or null when
   * the payload is unusable (missing content or an unknown kind). Tolerant of a
   * weak model: trims fields and defaults the title.
   */
  private normalizeNapkin(args: Record<string, unknown>): Napkin | null {
    const kinds: Napkin['kind'][] = ['code', 'markdown', 'mermaid', 'svg', 'image']
    const kind = kinds.find((k) => k === args.kind)
    const content = typeof args.content === 'string' ? args.content : ''
    if (!kind || !content.trim()) return null
    const title =
      typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'Napkin'
    const napkin: Napkin = { title, kind, content }
    if (typeof args.language === 'string' && args.language.trim())
      napkin.language = args.language.trim()
    if (typeof args.mimeType === 'string' && args.mimeType.trim())
      napkin.mimeType = args.mimeType.trim()
    if (typeof args.alt === 'string' && args.alt.trim()) napkin.alt = args.alt.trim()
    return napkin
  }

  /**
   * Coerce the model's `ask_napkin` arguments into a prompt plus a de-duplicated
   * list of at most six choices. Accepts either `{id?, label}` objects or bare
   * strings, defaults an id to its label, and drops empty/duplicate options.
   */
  private normalizeAsk(args: Record<string, unknown>): {
    title: string
    prompt: string
    choices: NapkinChoice[]
  } {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
    const title =
      typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'Quick question'
    const raw = Array.isArray(args.choices) ? args.choices : []
    const choices: NapkinChoice[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      let label = ''
      let id = ''
      if (typeof item === 'string') {
        label = item.trim()
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        label = typeof rec.label === 'string' ? rec.label.trim() : ''
        id = typeof rec.id === 'string' ? rec.id.trim() : ''
      }
      if (!label) continue
      if (!id) id = label
      if (seen.has(id)) continue
      seen.add(id)
      choices.push({ id, label })
      if (choices.length >= 6) break
    }
    return { title, prompt, choices }
  }

  /**
   * Coerce the model's `create_pitcher` arguments into a clean, safe draft, or
   * null when unusable (no prompt). Tolerant of a weak model's rough output:
   * clamps the name, defaults the output to 'chat', and normalizes the trigger
   * (a daily/weekly/monthly one needs a valid 24-hour HH:MM time, else it falls
   * back to on-open). The
   * proposed tool whitelist is filtered to tools that actually exist right now
   * (a hallucinated name is dropped) and merely PRE-SELECTS them in the review
   * editor , the user still confirms/edits the list before it's saved, so the
   * model can't grant a task tools the user didn't approve.
   */
  private normalizePitcherDraft(args: Record<string, unknown>): {
    name: string
    prompt: string
    trigger: PitcherTrigger
    output: PitcherOutput
    allowedTools: string[]
  } | null {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
    if (!prompt) return null
    const rawName = typeof args.name === 'string' ? args.name.trim() : ''
    const name = (rawName || 'Scheduled task').slice(0, 80)
    // Default to serving a saved conversation; only 'napkin' opts into the panel.
    const output: PitcherOutput = args.output === 'napkin' ? 'napkin' : 'chat'

    // Accept the trigger as a nested object or a loose top-level `at` string;
    // anything that can't be read becomes on-open.
    const trigger = normalizeTrigger(args.trigger, args.at)

    // Pre-select the proposed tools, but keep only ones that really exist so a
    // made-up name can't slip through; the user reviews the checked list before
    // saving.
    const available = new Set(
      this.mcp
        .getOpenAiTools()
        .flatMap((tool) => (tool.type === 'function' ? [tool.function.name] : []))
    )
    const rawTools = Array.isArray(args.allowedTools) ? args.allowedTools : []
    const allowedTools = [
      ...new Set(
        rawTools
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.trim())
          .filter((x) => available.has(x))
      )
    ]

    return { name, prompt, trigger, output, allowedTools }
  }

  // Answer a tool call that cannot run (unknown tool, unusable arguments) with a
  // failed result, so every call keeps a result and the failure counts.
  private failCall(
    call: ChatCompletionMessageToolCall,
    messages: ChatCompletionMessageParam[],
    emit: (event: AgentEvent) => void,
    outcome: ToolOutcome,
    turn: TurnState,
    label: { server: string; tool: string },
    text: string,
    identity: string
  ): void {
    outcome.failed++
    outcome.calls.push(identity)
    turn.stats.toolFailures++
    const result: Extract<AgentEvent, { type: 'tool_result' }> = {
      type: 'tool_result', server: label.server, tool: label.tool, ok: false,
      args: call.type === 'function' ? call.function.arguments : undefined,
      preview: text.slice(0, 280), output: text
    }
    turn.stats.receipt = recordTurnReceipt(turn.stats.receipt, result)
    emit(result)
    messages.push({ role: 'tool', tool_call_id: call.id, content: text })
  }

  private async executeCall(
    call: ChatCompletionMessageToolCall,
    messages: ChatCompletionMessageParam[],
    activeTools: ChatCompletionTool[],
    allMcpTools: ChatCompletionTool[],
    emit: (event: AgentEvent) => void,
    approve: ApproveFn,
    askNapkin: AskNapkinFn | undefined,
    proposePitcher: ProposePitcherFn | undefined,
    outcome: ToolOutcome,
    turn: TurnState,
    signal?: AbortSignal
  ): Promise<void> {
    if (call.type !== 'function') return
    const qualified = call.function.name

    let args: Record<string, unknown> = {}
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {}
    } catch (err) {
      // Never run a tool on guessed arguments: tell the model exactly what was
      // wrong so it can resend valid JSON.
      outcome.failed++
      outcome.calls.push(`${qualified}\0${call.function.arguments}`)
      turn.stats.toolFailures++
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content:
          `The arguments for ${qualified} were not valid JSON (${err instanceof Error ? err.message : String(err)}), ` +
          'so nothing was run. Resend the call with valid, complete JSON arguments; if the ' +
          'payload is large, split it into smaller calls.'
      })
      return
    }

    if (qualified === DISCOVER_TOOLS) {
      const query = typeof args.query === 'string' ? args.query.trim().toLocaleLowerCase() : ''
      const matches = this.mcp
        .getTools()
        .filter((tool) => !query || `${tool.qualifiedName} ${tool.description}`.toLocaleLowerCase().includes(query))
        .slice(0, 100)
        .map((tool) => `${tool.qualifiedName}: ${tool.description.slice(0, 240)}`)
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content:
          matches.length > 0
            ? `Available local tools (load a tool before calling it):\n${matches.join('\n')}`
            : query
              ? `No available tools matched "${query}". Try broader search terms.`
              : 'No local MCP tools are currently connected.'
      })
      return
    }

    if (qualified === LOAD_TOOLS) {
      const requested = Array.isArray(args.names)
        ? [...new Set(args.names.filter((name): name is string => typeof name === 'string'))]
        : []
      const byName = new Map(
        allMcpTools.flatMap((tool) =>
          tool.type === 'function' ? [[tool.function.name, tool] as const] : []
        )
      )
      const unknown = requested.filter((name) => !byName.has(name))
      const loaded = requested.filter((name) => byName.has(name) && !activeTools.some(
        (tool) => tool.type === 'function' && tool.function.name === name
      ))
      activeTools.push(...loaded.map((name) => byName.get(name)!))
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content:
          loaded.length > 0
            ? `Loaded ${loaded.join(', ')}${unknown.length > 0 ? `; unavailable: ${unknown.join(', ')}` : ''}. These tools are now available for the rest of this turn.`
            : unknown.length > 0
              ? `No tools were loaded. These names are not available: ${unknown.join(', ')}. Use discover_tools to find valid names.`
              : 'Those tools are already loaded for this turn.'
      })
      return
    }

    // The built-in planning tool is handled in-process: no MCP server owns it
    // and it never needs user approval. Surface the plan to the UI and hand a
    // short acknowledgement back to the model so it keeps working.
    if (qualified === PLAN_TOOL) {
      const content = this.updatePlan(turn, args)
      this.emitPlan(turn, emit)
      messages.push({ role: 'tool', tool_call_id: call.id, content })
      return
    }

    // `start_plan`: block on the user's approval of the saved plan. Approved, the
    // rest of the turn runs in the mode they picked.
    if (qualified === START_PLAN_TOOL) {
      let content: string
      if (turn.mode !== 'plan' || !turn.approvePlan) {
        content = 'No approval is needed here; do what the user asked.'
      } else if (!turn.plan) {
        content = 'There is no saved plan yet. Save one with update_plan first.'
      } else {
        const runAs = await turn.approvePlan(turn.plan)
        if (signal?.aborted) {
          this.skipCall(call, messages)
          return
        }
        if (runAs) {
          turn.mode = runAs
          turn.messaged = false
          turn.plan = { ...turn.plan, status: 'running' }
          this.emitPlan(turn, emit)
          content =
            'The user approved the plan. Carry it out now, step by step, and update it as you go.'
        } else {
          content = 'The user has not approved the plan. Change nothing; ask what they want changed.'
        }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content })
      return
    }

    // `show_napkin`: display a rich artifact in the side panel. Handled in
    // process (no MCP server, no approval); the model gets a short ack so it
    // keeps replying in text alongside the visual.
    if (qualified === SHOW_NAPKIN_TOOL) {
      const napkin = this.normalizeNapkin(args)
      if (napkin) {
        emit({ type: 'napkin_show', napkin })
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: `Displayed "${napkin.title}" (${napkin.kind}) on the napkin panel for the user.`
        })
      } else {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content:
            'Napkin not shown: provide non-empty content and a valid kind ' +
            '(code, markdown, mermaid, svg, image).'
        })
      }
      return
    }

    // `ask_napkin`: block on a multiple-choice clarification. Without an
    // interactive handler (non-interactive caller), tell the model to ask in
    // text instead of hanging.
    if (qualified === ASK_NAPKIN_TOOL) {
      const { title, prompt, choices } = this.normalizeAsk(args)
      if (!askNapkin || choices.length === 0) {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content:
            'Could not present a choice prompt; ask the user directly in your text reply instead.'
        })
        return
      }
      const chosen = await askNapkin({ title, prompt, choices })
      // A Stop declines the open question; that is not the user's answer.
      if (signal?.aborted) {
        this.skipCall(call, messages)
        return
      }
      const picked = choices.find((c) => c.id === chosen)
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: `The user selected: ${picked ? picked.label : chosen}. Continue based on this choice.`
      })
      return
    }

    // `create_pitcher`: propose a scheduled task the user reviews and confirms.
    // Handled in-process; blocks on the user's decision. Absent the interactive
    // callback (i.e. during a pour) the tool isn't even exposed, but guard
    // anyway so a stray call is refused rather than silently creating a task.
    if (qualified === CREATE_PITCHER_TOOL) {
      if (this.holdsChanges(turn)) {
        this.holdCall(call, messages, emit, turn, qualified)
        return
      }
      const draft = this.normalizePitcherDraft(args)
      if (!proposePitcher || !draft) {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: !proposePitcher
            ? 'Scheduling is not available here; tell the user to create the task from the ' +
              'Pitchers panel instead.'
            : 'Could not draft the task: provide a non-empty prompt and a valid trigger ' +
              '(daily/weekly/monthly with an HH:MM time, interval, or on-open).'
        })
        return
      }
      const result = await proposePitcher(draft)
      if (signal?.aborted) {
        this.skipCall(call, messages)
        return
      }
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: result.saved
          ? `The user reviewed and saved the scheduled task "${result.name}"; it will run on ` +
            `its trigger. Briefly confirm this to the user.`
          : 'The user cancelled the scheduled task, so nothing was created. Do not retry unless ' +
            'they ask again.'
      })
      return
    }

    // From here on it is a real tool. A slightly wrong name (another case, a missing
    // server prefix) is resolved to the tool meant; an unknown one is answered with
    // the closest names, before anything is put in front of the user for approval.
    const available = activeTools.flatMap((tool) =>
      tool.type === 'function' && !BUILTIN_TOOLS.has(tool.function.name)
        ? [tool.function.name]
        : []
    )
    const allAvailable = allMcpTools.flatMap((tool) =>
      tool.type === 'function' ? [tool.function.name] : []
    )
    // Held calls stop here, before loading, validation or approval: they will not run.
    const holds = (name: string): boolean => this.holdsChanges(turn) && !this.isReadOnly(name)
    if (allAvailable.includes(qualified) && holds(qualified)) {
      this.holdCall(call, messages, emit, turn, qualified)
      return
    }
    // Loaded tools win a loose name; otherwise it may mean one that is not loaded yet.
    const known = available.length > 0 ? available : allAvailable
    let resolution = resolveToolName(qualified, known)
    if (!resolution.name) {
      const wider = resolveToolName(qualified, allAvailable)
      if (wider.name) resolution = wider
    }
    const [rawServer, ...rawRest] = qualified.split('__')
    if (!resolution.name) {
      this.failCall(
        call,
        messages,
        emit,
        outcome,
        turn,
        { server: rawServer, tool: rawRest.join('__') || qualified },
        describeUnknownTool(qualified, resolution, known),
        callIdentity(qualified, args)
      )
      return
    }
    const target = resolution.name
    // A slightly wrong name only turns out to be a change once it is resolved.
    if (holds(target)) {
      this.holdCall(call, messages, emit, turn, target)
      return
    }
    // Loading lasts one turn, so models call a tool they used before without loading
    // it again. Refusing would throw away the arguments (a whole file, at times), so
    // load it here. Checks and approval below still apply.
    if (!available.includes(target)) {
      activeTools.push(
        ...allMcpTools.filter((tool) => tool.type === 'function' && tool.function.name === target)
      )
    }
    const [serverId, ...rest] = target.split('__')
    const toolLabel = rest.join('__') || target
    turn.stats.toolCalls++

    // Fix what a weak model gets wrong about its arguments (numbers sent as
    // strings, null for an optional field, a list sent as JSON text) and refuse a
    // call that can never succeed, with a message the model can act on.
    const prepared = prepareToolArguments(this.mcp.getToolSchema?.(target), args)
    // Calls are compared as they will be sent, so "100" and 100 are the same call.
    const sent = prepared.problems.length > 0 ? args : prepared.args

    // The same call, again and again, is a loop. It gets a note on the way, and
    // past the limit it is not run at all and the turn ends.
    const verdict = turn.guard.before(target, sent)
    if (verdict.kind === 'stop') {
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: notes.repeatBlockedResult(toolLabel, verdict.count)
      })
      turn.halt = {
        reason: 'repeat_guard',
        detail:
          `${toolLabel} was called with the same arguments ${verdict.count} times in a row, so the ` +
          'turn was stopped. Send a new message to continue.'
      }
      return
    }

    if (prepared.problems.length > 0) {
      const text =
        `Invalid arguments for ${toolLabel}, so nothing was run:\n- ` +
        `${prepared.problems.join('\n- ')}\nSend the call again with corrected arguments.`
      const repeats = turn.guard.after(target, args, text)
      this.failCall(
        call,
        messages,
        emit,
        outcome,
        turn,
        { server: serverId, tool: toolLabel },
        repeats.length > 0 ? `${text}\n\n${repeats.join('\n')}` : text,
        callIdentity(target, args)
      )
      return
    }
    args = prepared.args

    // Gate on user approval BEFORE announcing/executing the call. A denied tool
    // gets a synthetic result so the model can react rather than hang. A denial
    // may carry a reason (e.g. a pour blocking a tool not in its allow-list) so
    // the transcript and the model see *why*, not a generic "denied by user".
    let decision: ApproveResult
    try {
      decision = await approve({ server: serverId, tool: toolLabel, qualified: target, args })
    } catch (err) {
      if (!(err instanceof FilePreviewError)) throw err
      if (signal?.aborted) {
        this.skipCall(call, messages)
        return
      }
      const text = boundToolResult(
        neutralizeNoteLabel(`Tool error: ${err.message}`),
        resolveResultCap(turn.contextSize, this.options.toolResultMaxChars)
      ).text
      this.failCall(
        call,
        messages,
        emit,
        outcome,
        turn,
        { server: serverId, tool: toolLabel },
        text,
        callIdentity(target, args)
      )
      return
    }
    // A Stop declines the open approval; that is not the user's decision, so it is
    // not recorded as one.
    if (signal?.aborted) {
      if (typeof decision !== 'boolean' && decision.filePreviewId) {
        this.mcp.discardFilePreview(decision.filePreviewId)
      }
      this.skipCall(call, messages)
      return
    }
    const allowed = typeof decision === 'boolean' ? decision : decision.allowed
    const denyReason = typeof decision === 'boolean' ? undefined : decision.reason
    if (!allowed) {
      const result: Extract<AgentEvent, { type: 'tool_result' }> = {
        type: 'tool_result',
        server: serverId,
        tool: toolLabel,
        ok: false,
        args,
        preview: denyReason ?? 'Denied by user'
      }
      turn.stats.receipt = recordTurnReceipt(turn.stats.receipt, result)
      emit(result)
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: denyReason
          ? `${denyReason} Do not retry it; continue without it and tell the user how to enable it if they need it.`
          : 'The user denied permission to run this tool. Do not retry it; continue without it.'
      })
      return
    }

    emit({ type: 'tool_call', server: serverId, tool: toolLabel, args, callId: call.id })
    const startedAt = performance.now()

    let resultText: string
    let resultImages: { data: string; mimeType: string }[] = []
    let resultFileChange: { path: string; diff: string; undoToken?: string; warning?: string } | undefined
    let savedDocumentPath: string | undefined
    let ok = true
    try {
      const filePreviewId = typeof decision === 'boolean' ? undefined : decision.filePreviewId
      const result = await this.mcp.callTool(target, args, {
        signal,
        ...(filePreviewId ? { previewId: filePreviewId } : {}),
        ...(turn.toolContext ? { context: turn.toolContext() } : {})
      })
      resultText = result.text
      resultImages = result.images
      if (result.documents && !result.documents.stagedId) savedDocumentPath = result.documents.path
      // A saved document gets a way to its folder, like other files.
      if (result.documents && !result.documents.stagedId) {
        const folderPath = dirname(result.documents.path)
        emit({
          type: 'napkin_show',
          napkin: {
            title: `Saved ${basename(result.documents.path)}`,
            kind: 'markdown',
            content: `**Saved to:** ${result.documents.path}\n\nClick the folder icon in the napkin header to open this location.`,
            folderPath
          }
        })
      }
      const mutationWarning = this.mcp.fileMutationWarning?.(target)
      resultFileChange =
        result.fileChange ??
        (mutationWarning
          ? {
              path: typeof args.path === 'string' ? args.path : target,
              diff: '',
              warning: mutationWarning
            }
          : undefined)
    } catch (err) {
      ok = false
      resultText = signal?.aborted
        ? INTERRUPTED_RESULT
        : `Tool call failed: ${err instanceof Error ? err.message : String(err)}`
    }
    const output = resultText
    const durationMs = performance.now() - startedAt
    // Stop pressed while the call ran: it was cancelled, and the turn ends.
    if (signal?.aborted) {
      const result: Extract<AgentEvent, { type: 'tool_result' }> = {
        type: 'tool_result',
        server: serverId,
        tool: toolLabel,
        ok: false,
        callId: call.id,
        output,
        durationMs,
        preview: resultText.slice(0, 280),
        ...(resultFileChange ? { fileChange: resultFileChange } : {})
      }
      turn.stats.receipt = recordTurnReceipt(turn.stats.receipt, result)
      emit(result)
      messages.push({ role: 'tool', tool_call_id: call.id, content: resultText })
      return
    }

    // Tool output is data, not the app speaking: defang the note label so a page or
    // a file can't pose as a message from the app, and keep the start and end of a
    // result that is too big for the context window.
    resultText = boundToolResult(
      neutralizeNoteLabel(resultText),
      resolveResultCap(turn.contextSize, this.options.toolResultMaxChars)
    ).text

    // A failed image-generation call (whether it threw or returned an MCP error
    // result) over a missing model gets a decisive recovery instruction instead
    // of the opaque error, so the model lists/retries or stops cleanly rather
    // than ruminating. No-op for successful calls and non-image failures.
    const recovery = imageModelRecoveryHint(toolLabel, resultText)
    if (recovery) resultText = recovery
    const failed = !ok || resultText.startsWith('Tool error:')
    if (failed) {
      outcome.failed++
      outcome.calls.push(callIdentity(target, args))
      turn.stats.toolFailures++
    } else {
      outcome.ok++
    }
    // Surface any image the tool produced (e.g. lemonade_generate_image) on the
    // napkin panel so the user actually sees it , the bytes are kept out of the
    // model's context, so without this they'd be lost and the model would only
    // be able to describe the result.
    if (ok && resultImages.length > 0) {
      resultImages.forEach((img, i) => {
        const napkin: Napkin = {
          title: resultImages.length > 1 ? `${toolLabel} (image ${i + 1})` : toolLabel,
          kind: 'image',
          content: img.data,
          mimeType: img.mimeType
        }
        emit({ type: 'napkin_show', napkin })
      })
    }

    // If a filesystem tool succeeds, try to extract the folder path and show it
    if (!failed) {
      const resultFolder = extractFolderPathFromToolResult(toolLabel, resultText)
      if (resultFolder) {
        const folderPath = isAbsolute(resultFolder) ? resultFolder : undefined
        const napkin: Napkin = {
          title: folderPath ? `Files saved to ${basename(folderPath) || folderPath}` : 'Files saved',
          kind: 'markdown',
          ...(folderPath
            ? { content: `**Saved to:** ${folderPath}\n\nClick the folder icon in the napkin header to open this location in explorer.`, folderPath }
            : { content: 'The tool reported a save but did not provide an absolute destination.' })
        }
        emit({ type: 'napkin_show', napkin })
      }
    }

    const resultEvent: Extract<AgentEvent, { type: 'tool_result' }> = {
      type: 'tool_result',
      server: serverId,
      tool: toolLabel,
      ok: !failed,
      callId: call.id,
      args,
      output,
      durationMs,
      preview: resultText.slice(0, 280),
      ...(resultFileChange
        ? { fileChange: resultFileChange }
        : savedDocumentPath
          ? { fileChange: { path: savedDocumentPath, diff: '' } }
          : {})
    }
    turn.stats.receipt = recordTurnReceipt(turn.stats.receipt, resultEvent)
    emit(resultEvent)

    // What the model reads next to the result: a hint for a failure, and a note
    // when the same call keeps coming back.
    let content = resultText
    if (failed && !recovery) content += errorHint(toolLabel, resultText) ?? TOOL_FAILURE_HINT
    const guardNotes = turn.guard.after(target, args, resultText)
    if (guardNotes.length > 0) content += `\n\n${guardNotes.join('\n')}`
    if (resolution.renamed) {
      content += `\n\n(The tool is named ${target}; call it by that exact name.)`
    }
    messages.push({ role: 'tool', tool_call_id: call.id, content })
  }
}
