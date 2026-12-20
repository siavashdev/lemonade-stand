import { createHash } from 'node:crypto'
import { repeatNote, sameResultNote, sameToolNote } from './notes'

// Guards against an agent that keeps doing the same thing. They watch the real tool
// calls of one turn, in order, and answer two questions: should this call run at
// all, and is there something the model should be told about what it just did.
//   - Exact repeat: the same call (same tool, same arguments) again and again. A note
//     is added to the result at the 3rd and 8th time, and the 12th is not run.
//   - Same tool many times in a row, or the same result again and again: notes only.
// A message from the user resets everything.

export interface GuardLimits {
  /** Identical calls in a row after which the result carries a note, and a second one. */
  noteAt: number
  secondNoteAt: number
  /** The identical call that is no longer run. */
  stopAt: number
  /** Calls to one tool in a row (any arguments) before a note. */
  sameToolAt: number
  /** The same result from one tool in a row (any arguments) before a note. */
  sameResultAt: number
}

export const DEFAULT_GUARD_LIMITS: GuardLimits = {
  noteAt: 3,
  secondNoteAt: 8,
  stopAt: 12,
  sameToolAt: 10,
  sameResultAt: 4
}

export type CallVerdict = { kind: 'ok' } | { kind: 'stop'; count: number }

/** Tools whose output legitimately changes while the call stays the same (a page,
 * a directory, a status). Calling them again with the same arguments only counts
 * as a repeat while their results stay identical too. */
const RESULT_AWARE = /(snapshot|screenshot|wait|poll|status|click|press|scroll|hover|tabs|list_|get_)/i

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** The arguments as one string that does not depend on key order. */
export function stableStringify(value: unknown): string {
  return stable(value)
}

function hashResult(text: string): string {
  // The whole result: a page whose top stays put while the rest changes is not a repeat.
  const normalized = text.replace(/\s+/g, ' ').trim()
  return createHash('sha1').update(normalized).digest('hex')
}

export class LoopGuard {
  private readonly limits: GuardLimits
  private lastKey = ''
  private lastKeyHash = ''
  /** Consecutive calls with `lastKey` (for result-aware tools: with the same result). */
  private run = 0
  private lastTool = ''
  private toolRun = 0
  private toolNoted = false
  private resultTool = ''
  private resultHash = ''
  private resultRun = 0
  private resultNoted = false

  constructor(limits: Partial<GuardLimits> = {}) {
    this.limits = { ...DEFAULT_GUARD_LIMITS, ...limits }
  }

  /** Ask before running a call. `stop` means: do not run it, end the turn. */
  before(tool: string, args: unknown): CallVerdict {
    const key = `${tool}\0${stable(args)}`
    const count = (key === this.lastKey ? this.run : 0) + 1
    return count >= this.limits.stopAt ? { kind: 'stop', count } : { kind: 'ok' }
  }

  /** Record a finished call. Returns the notes to append to its result. */
  after(tool: string, args: unknown, result: string): string[] {
    const notes: string[] = []
    const key = `${tool}\0${stable(args)}`
    const hash = hashResult(result)

    if (key !== this.lastKey) {
      this.lastKey = key
      this.run = 1
    } else if (RESULT_AWARE.test(tool) && hash !== this.lastKeyHash) {
      this.run = 1
    } else {
      this.run++
    }
    this.lastKeyHash = hash
    if (this.run === this.limits.noteAt || this.run === this.limits.secondNoteAt) {
      notes.push(repeatNote(this.run))
    }

    if (tool === this.lastTool) {
      this.toolRun++
    } else {
      this.lastTool = tool
      this.toolRun = 1
      this.toolNoted = false
    }
    if (this.toolRun >= this.limits.sameToolAt && !this.toolNoted) {
      this.toolNoted = true
      notes.push(sameToolNote(tool, this.toolRun))
    }

    if (tool === this.resultTool && hash === this.resultHash) {
      this.resultRun++
    } else {
      this.resultTool = tool
      this.resultHash = hash
      this.resultRun = 1
      this.resultNoted = false
    }
    if (this.resultRun >= this.limits.sameResultAt && !this.resultNoted) {
      this.resultNoted = true
      // An identical call already got the repeat note; don't say the same thing twice.
      if (notes.length === 0) notes.push(sameResultNote(tool, this.resultRun))
    }
    return notes
  }

  /** The user sent a message: whatever happened before no longer counts. */
  reset(): void {
    this.lastKey = ''
    this.lastKeyHash = ''
    this.run = 0
    this.lastTool = ''
    this.toolRun = 0
    this.toolNoted = false
    this.resultTool = ''
    this.resultHash = ''
    this.resultRun = 0
    this.resultNoted = false
  }
}

// "I'll now ...", "Let me ...", "Appending the results now": the model says what it
// is about to do. "Let me know", "I'll be happy to" and similar closings are not.
const FUTURE_ACTION =
  /^(?:(?:ok(?:ay)?|alright|sure|great|now|next|so|then)[,.!]?\s+)*(?:i(?:'ll| will|'m going to| am going to)|let me|let's|going to)\s+(?!know\b|be\b|leave\b|let\b|help\b|also\b|keep\b|stop\b|assume\b|wait\b|need\b|require\b|ask\b|await\b|confirm\b|pause\b)/i
const PRESENT_ACTION =
  /^(?:(?:now|next)[,]?\s+)?(?:appending|writing|creating|updating|saving|fetching|checking|running|doing|proceeding|starting|continuing|extracting|searching|reading|adding|processing|opening|navigating)\b[^.!?]*\b(?:now|next)\b/i

/** A short reply that announces the next action instead of taking it, so a turn
 * that used tools should not end on it. A question is the model waiting for the
 * user, not an announcement. */
export function looksLikeUnfinishedAnnouncement(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 900) return false
  if (trimmed.split(/\n\s*\n/).pop()!.includes('?')) return false
  const lastLine = trimmed.split(/\n+/).pop()!.trim()
  if (/:\s*$/.test(lastLine)) return true
  const sentences = trimmed.split(/(?<=[.!?])\s+/)
  const lastSentence = (sentences[sentences.length - 1] ?? '').trim()
  return FUTURE_ACTION.test(lastSentence) || PRESENT_ACTION.test(lastSentence)
}
