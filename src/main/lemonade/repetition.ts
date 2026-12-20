// Spots a model that has fallen into a degenerate loop while streaming: the same
// line or span of text over and over, or an endless run of whitespace. The watch
// sees every delta but only does real work once every few thousand characters,
// on a rolling window of the most recent text.

export type RepetitionKind = 'repeated-lines' | 'repeating-span' | 'whitespace'

export interface RepetitionOptions {
  /** Characters streamed before the first check. */
  firstCheckChars?: number
  /** Characters between one check and the next. */
  checkEveryChars?: number
  /** How much of the most recent text each check looks at. */
  tailChars?: number
  /** A run of this many whitespace characters in a row is a flood. */
  whitespaceRunChars?: number
}

const DEFAULT_FIRST_CHECK_CHARS = 16_000
const DEFAULT_CHECK_EVERY_CHARS = 8_000
const DEFAULT_TAIL_CHARS = 64_000
const DEFAULT_WHITESPACE_RUN_CHARS = 4_096

// Repeated lines: at least MIN_LINES non-empty lines, where the lines seen
// MIN_LINE_REPEATS times or more fill at least half of the text. Only lines of
// MIN_REPEATED_LINE_CHARS or more can make up that half: a loop repeats a sentence,
// while short boilerplate (`}`, `</tr>`, `enabled: true`) is what long CSS, YAML,
// HTML and nested lists are legitimately full of.
const MIN_LINES = 5
const MIN_LINE_REPEATS = 5
const MIN_REPEATED_LINE_CHARS = 24

// Repeating span: the last PROBE_CHARS characters are looked up earlier in the
// text; the distance to an earlier hit is a candidate period.
const PROBE_CHARS = 60
const MAX_PROBE_HITS = 8
const MIN_SPAN_REPEATS = 5
const MIN_SPAN_CHARS = 300

/** Same set as the regex \s and String.trim, without a regex call per character. */
function isWhitespace(code: number): boolean {
  if (code < 128) return code === 32 || (code >= 9 && code <= 13)
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

function hasRepeatedLines(text: string): boolean {
  const counts = new Map<string, number>()
  let lines = 0
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    lines++
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  if (lines < MIN_LINES || counts.size * 2 > lines) return false
  let repeated = 0
  for (const [line, count] of counts) {
    if (count >= MIN_LINE_REPEATS && line.length >= MIN_REPEATED_LINE_CHARS) repeated += line.length * count
  }
  return repeated * 2 >= text.length
}

// Number of characters at the end of the text that repeat with the given period,
// counting the first period itself.
function periodicTail(text: string, period: number): number {
  let k = text.length - 1
  while (k >= period && text.charCodeAt(k) === text.charCodeAt(k - period)) k--
  return text.length - 1 - k + period
}

function hasRepeatingSpan(text: string): boolean {
  if (text.length < 2 * PROBE_CHARS) return false
  const probeAt = text.length - PROBE_CHARS
  const probe = text.slice(probeAt)
  let from = probeAt - 1
  for (let hits = 0; hits < MAX_PROBE_HITS && from >= 0; hits++) {
    const at = text.lastIndexOf(probe, from)
    if (at < 0) return false
    const period = probeAt - at
    if (periodicTail(text, period) >= Math.max(MIN_SPAN_REPEATS * period, MIN_SPAN_CHARS)) {
      return true
    }
    from = at - 1
  }
  return false
}

/** Check one block of text (the tail of a stream) for a degenerate loop. */
export function findRepetition(text: string): Exclude<RepetitionKind, 'whitespace'> | null {
  if (hasRepeatedLines(text)) return 'repeated-lines'
  if (hasRepeatingSpan(text)) return 'repeating-span'
  return null
}

function atLeastOne(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

export class RepetitionWatch {
  private readonly checkEveryChars: number
  private readonly tailChars: number
  private readonly whitespaceRunChars: number
  private nextCheckAt: number
  private chunks: string[] = []
  private total = 0
  private whitespaceRun = 0
  private found: RepetitionKind | null = null

  constructor(options: RepetitionOptions = {}) {
    this.nextCheckAt = atLeastOne(options.firstCheckChars, DEFAULT_FIRST_CHECK_CHARS)
    this.checkEveryChars = atLeastOne(options.checkEveryChars, DEFAULT_CHECK_EVERY_CHARS)
    this.tailChars = atLeastOne(options.tailChars, DEFAULT_TAIL_CHARS)
    this.whitespaceRunChars = atLeastOne(options.whitespaceRunChars, DEFAULT_WHITESPACE_RUN_CHARS)
  }

  get triggered(): boolean {
    return this.found !== null
  }

  get kind(): RepetitionKind | null {
    return this.found
  }

  /**
   * Feed the next streamed chunk. Returns true as soon as the text is degenerate,
   * and keeps returning true after that.
   */
  feed(delta: string): boolean {
    if (!delta) return this.found !== null
    let from = 0
    while (this.found === null && from < delta.length) {
      // Cut at every check boundary so the verdict doesn't depend on chunk sizes.
      const end = Math.min(delta.length, from + (this.nextCheckAt - this.total))
      this.take(from === 0 && end === delta.length ? delta : delta.slice(from, end))
      from = end
    }
    return this.found !== null
  }

  private take(piece: string): void {
    this.chunks.push(piece)
    this.total += piece.length
    let run = this.whitespaceRun
    for (let i = 0; i < piece.length; i++) {
      run = isWhitespace(piece.charCodeAt(i)) ? run + 1 : 0
      if (run >= this.whitespaceRunChars) {
        this.stop('whitespace')
        return
      }
    }
    this.whitespaceRun = run
    if (this.total >= this.nextCheckAt) this.check()
  }

  private check(): void {
    const text = this.chunks.join('')
    const tail = text.length > this.tailChars ? text.slice(text.length - this.tailChars) : text
    this.chunks = [tail]
    this.nextCheckAt += this.checkEveryChars
    const kind = findRepetition(tail)
    if (kind) this.stop(kind)
  }

  private stop(kind: RepetitionKind): void {
    this.found = kind
    this.chunks = []
  }
}
