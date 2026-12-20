import { describe, expect, it } from 'vitest'
import { RepetitionError, StallError } from '../src/main/lemonade/errors'
import {
  findRepetition,
  RepetitionWatch,
  type RepetitionKind
} from '../src/main/lemonade/repetition'

// The default firstCheckChars and checkEveryChars of a RepetitionWatch.
const FIRST_CHECK = 16_000
const CHECK_EVERY = 8_000

const WORDS = `
  time person year way day thing man world life hand
  part child eye woman place work week case point government
  company number group problem fact be have do say get
  make go know take see come think look want give
  use find tell ask seem feel try leave call good
  new first last long great little own other old right
  big high different small large next early young important few
  public bad same able to of in for on with
  at by from up about into over after beneath under
  above the and but or as if when than because
  while where so though since until whether before although nor
  like through back much should could would might must can
  will shall just still even also never always often sometimes
  already again almost enough quite rather really very too here
  there everywhere nothing something everything anything someone everyone river mountain
  garden window kitchen street market village season winter summer morning
  evening night story letter picture music language question answer reason
  idea moment voice paper water light field machine engine signal
  memory pattern bridge island forest valley harbor candle copper silver
  ocean planet lantern meadow granite compass orchard tunnel ribbon harvest
`
  .trim()
  .split(/\s+/)

function makeRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

function makeSentence(random: () => number): string {
  const words = Array.from(
    { length: 6 + Math.floor(random() * 10) },
    () => WORDS[Math.floor(random() * WORDS.length)]
  )
  return words.join(' ').replace(/^./, (first) => first.toUpperCase()) + '.'
}

function makeProse(chars: number, seed = 1): string {
  const random = makeRandom(seed)
  const paragraphs: string[] = []
  let length = 0
  while (length < chars) {
    const count = 3 + Math.floor(random() * 4)
    const paragraph = Array.from({ length: count }, () => makeSentence(random)).join(' ')
    paragraphs.push(paragraph)
    length += paragraph.length + 2
  }
  return paragraphs.join('\n\n').slice(0, chars)
}

function makeTable(rows: number, seed = 2): string {
  const random = makeRandom(seed)
  const word = () => WORDS[Math.floor(random() * WORDS.length)]
  const lines = ['| id | name | category | price |', '| --- | --- | --- | --- |']
  for (let id = 1; id <= rows; id++) {
    lines.push(`| ${id} | ${word()} ${word()} | ${word()} | ${(random() * 100).toFixed(2)} |`)
  }
  return lines.join('\n') + '\n'
}

function makeJson(items: number, indent: number, seed = 3): string {
  const random = makeRandom(seed)
  const objects = Array.from({ length: items }, (_, id) => ({
    id,
    title: makeSentence(random),
    score: Math.round(random() * 100_000) / 100
  }))
  return JSON.stringify(objects, null, indent)
}

// The same line twice, then a line of prose that never repeats, 150 times over.
function makeRepeatedLines(): string {
  const random = makeRandom(7)
  const loopLine = 'Let me try that one more time and see what happens.'
  const lines: string[] = []
  for (let i = 0; i < 150; i++) lines.push(loopLine, loopLine, makeSentence(random))
  return lines.join('\n')
}

const LOOP_SENTENCE = 'I will check the configuration file again to make sure it is in order.'
const SENTENCE_LOOP = Array.from({ length: 400 }, () => LOOP_SENTENCE).join(' ')

function* pieces(text: string, size: number): Generator<string> {
  for (let at = 0; at < text.length; at += size) yield text.slice(at, at + size)
}

/**
 * Feed the text in fixed-size chunks, optionally with an empty chunk around each one.
 * Returns the characters fed when the watch fired.
 */
function feedAll(
  watch: RepetitionWatch,
  text: string,
  size: number,
  withEmpties = false
): number | null {
  let fed = 0
  for (const piece of pieces(text, size)) {
    if (withEmpties) watch.feed('')
    fed += piece.length
    if (watch.feed(piece)) return fed
    if (withEmpties) watch.feed('')
  }
  return null
}

function expectQuiet(text: string): void {
  const watch = new RepetitionWatch()
  expect(feedAll(watch, text, 50)).toBeNull()
  expect(watch.triggered).toBe(false)
  expect(watch.kind).toBeNull()
  expect(findRepetition(text)).toBeNull()
}

describe('findRepetition', () => {
  it('flags a sentence repeated back to back as a repeating span', () => {
    expect(findRepetition(SENTENCE_LOOP)).toBe('repeating-span')
    expect(findRepetition('abc'.repeat(10_000))).toBe('repeating-span')
  })

  it('flags a line that fills most of the text even when other lines are interleaved', () => {
    expect(findRepetition(makeRepeatedLines())).toBe('repeated-lines')
  })

  it('calls a tail a loop only after five repeats and 300 characters', () => {
    expect(findRepetition('abc'.repeat(30))).toBeNull()
    expect(findRepetition('x'.repeat(299))).toBeNull()
    expect(findRepetition('x'.repeat(300))).toBe('repeating-span')

    const unit = makeProse(400).replace(/\s+/g, ' ').slice(0, 100)
    expect(findRepetition(unit.repeat(4))).toBeNull()
    expect(findRepetition(unit.repeat(5))).toBe('repeating-span')
  })

  it('does not flag normal prose', () => {
    expect(findRepetition(makeProse(64_000))).toBeNull()
  })

  it('does not flag long structured output whose repeated lines are short boilerplate', () => {
    const css = Array.from({ length: 500 }, (_, i) => `.btn-${i} {\n  color: red;\n  margin: 0;\n}`)
    const yaml = Array.from({ length: 400 }, (_, i) => `- name: service-${i}\n  enabled: true\n  type: service`)
    const html = Array.from({ length: 600 }, (_, i) => `<tr>\n<td>${i}</td>\n<td>Active</td>\n</tr>`)
    const checklist = Array.from({ length: 400 }, (_, i) => `- [ ] Task ${i}\n  - Priority: high\n  - Owner: sam`)

    for (const items of [css, yaml, html, checklist]) {
      const text = items.join('\n')
      expect(text.length).toBeGreaterThan(FIRST_CHECK)
      expectQuiet(text)
    }
  })

  it('does not flag a numbered list, or code where repeated lines are a small share', () => {
    const random = makeRandom(5)
    const list = Array.from({ length: 600 }, (_, i) => `${i + 1}. ${makeSentence(random)}`)
    const code = Array.from({ length: 250 }, (_, i) =>
      [
        `function step${i}(value) {`,
        '  if (value) {',
        `    return '${makeSentence(random)}'`,
        '  }',
        '  return null',
        '}',
        ''
      ].join('\n')
    )
    expect(findRepetition(list.join('\n'))).toBeNull()
    expect(findRepetition(code.join('\n'))).toBeNull()
  })

  it('stays fast on 64k characters, including text built to defeat naive scans', () => {
    const started = performance.now()
    expect(findRepetition(makeProse(64_000))).toBeNull()
    expect(performance.now() - started).toBeLessThan(200)

    const hostile = [
      'a'.repeat(63_999) + 'b',
      ('a'.repeat(59) + 'b').repeat(1_000) + 'a'.repeat(60),
      'a\n'.repeat(32_000),
      Array.from({ length: 12_000 }, (_, i) => String(i)).join('\n')
    ]
    for (const text of hostile) {
      const hostileStart = performance.now()
      findRepetition(text)
      expect(performance.now() - hostileStart).toBeLessThan(200)
    }
  })
})

describe('RepetitionWatch', () => {
  it('stops a sentence repeated 400 times soon after the first check', () => {
    const watch = new RepetitionWatch()
    const fedAt = feedAll(watch, SENTENCE_LOOP, 7) ?? Infinity
    expect(watch.triggered).toBe(true)
    expect(watch.kind).toBe('repeating-span')
    expect(fedAt).toBeGreaterThanOrEqual(FIRST_CHECK)
    expect(fedAt).toBeLessThan(3 * FIRST_CHECK)
  })

  it('catches a loop that starts after normal text', () => {
    const watch = new RepetitionWatch()
    const fedAt = feedAll(watch, makeProse(10_000) + ' ' + SENTENCE_LOOP, 7) ?? Infinity
    expect(watch.kind).toBe('repeating-span')
    expect(fedAt).toBeLessThan(3 * FIRST_CHECK)
  })

  it('stops one line repeated 300 times among distinct lines of prose', () => {
    const watch = new RepetitionWatch()
    const fedAt = feedAll(watch, makeRepeatedLines(), 50) ?? Infinity
    expect(watch.kind).toBe('repeated-lines')
    expect(fedAt).toBeLessThan(3 * FIRST_CHECK)
  })

  it('stops a short-period loop', () => {
    const watch = new RepetitionWatch()
    expect(feedAll(watch, 'abc'.repeat(10_000), 100)).not.toBeNull()
    expect(watch.kind).toBe('repeating-span')
  })

  it('never triggers on 60k characters of normal prose', () => {
    expectQuiet(makeProse(60_000))
  })

  it('never triggers on a markdown table with 800 distinct rows', () => {
    const table = makeTable(800)
    expect(table.length).toBeGreaterThan(FIRST_CHECK + CHECK_EVERY)
    expectQuiet(table)

    const sameButForIds = ['| id | status |', '| --- | --- |']
    for (let id = 1; id <= 800; id++) {
      sameButForIds.push(`| ${id} | in stock, ships within two days |`)
    }
    expectQuiet(sameButForIds.join('\n'))
  })

  it('never triggers on a 20k-character JSON array of distinct objects', () => {
    for (const indent of [0, 2]) {
      const json = makeJson(220, indent)
      expect(json.length).toBeGreaterThanOrEqual(20_000)
      expectQuiet(json)
    }
  })

  it('triggers on a whitespace flood shorter than the first check', () => {
    const flood = ' \n'.repeat(2_500)
    expect(flood.length).toBeLessThan(FIRST_CHECK)
    const watch = new RepetitionWatch()
    const fedAt = feedAll(watch, flood, 10) ?? Infinity
    expect(watch.kind).toBe('whitespace')
    expect(fedAt).toBeGreaterThanOrEqual(4_096)
    expect(fedAt).toBeLessThan(5_000)
  })

  it('counts a whitespace run across chunks and resets it on any other character', () => {
    const watch = new RepetitionWatch()
    expect(watch.feed(' '.repeat(3_000))).toBe(false)
    expect(watch.feed('\t\n'.repeat(548))).toBe(true)
    expect(watch.kind).toBe('whitespace')

    const broken = new RepetitionWatch()
    expect(broken.feed(' '.repeat(4_095))).toBe(false)
    expect(broken.feed('x')).toBe(false)
    expect(broken.feed(' '.repeat(4_095))).toBe(false)
    expect(broken.triggered).toBe(false)

    // Reaching the limit in the middle of a chunk counts even though other text follows.
    const inside = new RepetitionWatch()
    expect(inside.feed(' '.repeat(4_094))).toBe(false)
    expect(inside.feed('   done')).toBe(true)
    expect(inside.kind).toBe('whitespace')
  })

  it('stays triggered with a stable kind', () => {
    const watch = new RepetitionWatch()
    expect(watch.feed(' '.repeat(5_000))).toBe(true)
    expect(watch.kind).toBe('whitespace')
    expect(watch.feed('some perfectly normal text')).toBe(true)
    expect(watch.feed('')).toBe(true)
    for (let i = 0; i < 400; i++) watch.feed(LOOP_SENTENCE + ' ')
    expect(watch.triggered).toBe(true)
    expect(watch.kind).toBe('whitespace')

    const looping = new RepetitionWatch()
    feedAll(looping, SENTENCE_LOOP, 50)
    expect(looping.kind).toBe('repeating-span')
    expect(looping.feed(' '.repeat(5_000))).toBe(true)
    expect(looping.kind).toBe('repeating-span')
  })

  it('gives the same verdict however the text is chunked, up to one huge chunk', () => {
    const loopThenProse = SENTENCE_LOOP.slice(0, 20_000) + ' ' + makeProse(80_000)
    const samples: Array<[string, string, RepetitionKind | null]> = [
      ['sentence loop', SENTENCE_LOOP, 'repeating-span'],
      ['repeated lines', makeRepeatedLines(), 'repeated-lines'],
      ['short period', 'abc'.repeat(10_000), 'repeating-span'],
      ['prose', makeProse(60_000), null],
      ['table', makeTable(800), null],
      ['whitespace', 'Sure.' + ' \n'.repeat(3_000), 'whitespace'],
      ['loop, then prose', loopThenProse, 'repeating-span']
    ]
    for (const [name, text, expected] of samples) {
      for (const size of [1, 7, 500, 8_000, text.length]) {
        const watch = new RepetitionWatch()
        feedAll(watch, text, size)
        expect({ name, size, kind: watch.kind }).toEqual({ name, size, kind: expected })
      }
    }
  })

  it('ignores empty chunks', () => {
    const idle = new RepetitionWatch()
    expect(idle.feed('')).toBe(false)
    expect(idle.triggered).toBe(false)
    expect(idle.kind).toBeNull()

    const text = 'abc'.repeat(10_000)
    const padded = new RepetitionWatch()
    const paddedAt = feedAll(padded, text, 100, true)
    expect(paddedAt).not.toBeNull()
    expect(paddedAt).toBe(feedAll(new RepetitionWatch(), text, 100))
    expect(padded.kind).toBe('repeating-span')
  })

  describe('with custom options', () => {
    it('checks at firstCheckChars and then every checkEveryChars', () => {
      const options = { firstCheckChars: 400, checkEveryChars: 200 }
      const loop = 'abc'.repeat(200)
      const first = new RepetitionWatch(options)
      expect(first.feed(loop.slice(0, 399))).toBe(false)
      expect(first.feed(loop.slice(399, 400))).toBe(true)

      const later = new RepetitionWatch(options)
      const fedAt = feedAll(later, makeProse(1_500) + ' ' + 'abc'.repeat(1_000), 1) ?? Infinity
      expect(later.kind).toBe('repeating-span')
      expect(fedAt).toBeGreaterThan(1_500)
      expect((fedAt - options.firstCheckChars) % options.checkEveryChars).toBe(0)
    })

    it('only looks at the most recent tailChars characters', () => {
      const loopLine = 'Let me try that one more time and see what happens.'
      const text = `${Array.from({ length: 60 }, () => loopLine).join('\n')}\n${makeProse(1_000)}`
      expect(text.length).toBeGreaterThan(4_000)

      expect(feedAll(new RepetitionWatch({ firstCheckChars: 4_000 }), text, 100)).not.toBeNull()
      const narrow = new RepetitionWatch({ firstCheckChars: 4_000, tailChars: 1_500 })
      expect(feedAll(narrow, text, 100)).toBeNull()
    })

    it('uses whitespaceRunChars as the flood length', () => {
      const short = new RepetitionWatch({ whitespaceRunChars: 50 })
      expect(feedAll(short, ' '.repeat(49), 1)).toBeNull()

      const watch = new RepetitionWatch({ whitespaceRunChars: 50 })
      expect(feedAll(watch, ' '.repeat(60), 1)).toBe(50)
      expect(watch.kind).toBe('whitespace')
    })
  })
})

describe('RepetitionError', () => {
  it('is an Error that records where the loop was seen', () => {
    const error = new RepetitionError('reasoning')
    expect(error).toBeInstanceOf(RepetitionError)
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('RepetitionError')
    expect(error.source).toBe('reasoning')
    expect(error.message).toBe('The model started repeating itself and was stopped.')
    expect(new RepetitionError('content', 'Stopped.').message).toBe('Stopped.')
    expect(new RepetitionError('content').source).toBe('content')
  })
})

describe('StallError', () => {
  it('describes an idle stall', () => {
    const error = new StallError('idle', 90)
    expect(error).toBeInstanceOf(StallError)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(RepetitionError)
    expect(error.name).toBe('StallError')
    expect(error.kind).toBe('idle')
    expect(error.seconds).toBe(90)
    expect(error.message).toBe(
      'The model produced no output for 90 seconds and the request was stopped.'
    )
  })

  it('describes a first-token stall', () => {
    const error = new StallError('first-token', 300)
    expect(error.kind).toBe('first-token')
    expect(error.seconds).toBe(300)
    expect(error.message).toBe(
      'The model did not start answering within 300 seconds and the request was stopped.'
    )
  })
})
