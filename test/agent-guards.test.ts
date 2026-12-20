import { describe, expect, it } from 'vitest'
import { LoopGuard, looksLikeUnfinishedAnnouncement, stableStringify } from '../src/main/agent/guards'
import { READ, WRITE, call, calls, harness, plan, say, tool } from './helpers/scripted-agent'

const EVAL = tool('srv__eval', { script: { type: 'string' } }, ['script'])
const SNAPSHOT = tool('srv__browser_snapshot', {})

describe('LoopGuard', () => {
  it('lets the same call run eleven times and stops the twelfth', () => {
    const guard = new LoopGuard()
    for (let i = 1; i <= 11; i++) {
      expect(guard.before('t', { a: 1 })).toEqual({ kind: 'ok' })
      guard.after('t', { a: 1 }, 'out')
    }
    expect(guard.before('t', { a: 1 })).toEqual({ kind: 'stop', count: 12 })
  })

  it('adds a note to the result of the 3rd and the 8th identical call, and no other', () => {
    const guard = new LoopGuard()
    const noted: number[] = []
    for (let i = 1; i <= 10; i++) {
      guard.before('t', {})
      if (guard.after('t', {}, `out ${i}`).some((n) => /identical arguments/.test(n))) noted.push(i)
    }
    expect(noted).toEqual([3, 8])
  })

  it('does not care about the order of the argument keys', () => {
    expect(stableStringify({ a: 1, b: { d: 1, c: 2 } })).toBe(stableStringify({ b: { c: 2, d: 1 }, a: 1 }))
    const guard = new LoopGuard({ stopAt: 3 })
    guard.after('t', { a: 1, b: 2 }, 'x')
    guard.after('t', { b: 2, a: 1 }, 'x')
    expect(guard.before('t', { a: 1, b: 2 })).toEqual({ kind: 'stop', count: 3 })
  })

  it('starts over when the arguments change, and when the user writes', () => {
    const guard = new LoopGuard({ stopAt: 3 })
    guard.after('t', { a: 1 }, 'x')
    guard.after('t', { a: 1 }, 'x')
    guard.after('t', { a: 2 }, 'x')
    expect(guard.before('t', { a: 2 })).toEqual({ kind: 'ok' })

    guard.after('t', { a: 2 }, 'x')
    guard.reset()
    expect(guard.before('t', { a: 2 })).toEqual({ kind: 'ok' })
  })

  it('only counts a page-observing tool as repeating while its result stays the same', () => {
    const guard = new LoopGuard({ stopAt: 4 })
    for (let i = 0; i < 20; i++) {
      expect(guard.before('srv__browser_snapshot', {})).toEqual({ kind: 'ok' })
      guard.after('srv__browser_snapshot', {}, `page ${i}`)
    }
    const stuck = new LoopGuard({ stopAt: 4 })
    for (let i = 0; i < 3; i++) stuck.after('srv__browser_snapshot', {}, 'same page')
    expect(stuck.before('srv__browser_snapshot', {})).toEqual({ kind: 'stop', count: 4 })
  })

  it('notes, once, a tool called ten times in a row, and not again until another tool is used', () => {
    const guard = new LoopGuard()
    const notes: string[] = []
    for (let i = 0; i < 25; i++) notes.push(...guard.after('srv__read', { path: `f${i}` }, `content ${i}`))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatch(/called srv__read 10 times in a row without using any other tool/)

    guard.after('srv__write', {}, 'ok')
    const again: string[] = []
    for (let i = 0; i < 12; i++) again.push(...guard.after('srv__read', { path: `g${i}` }, `other ${i}`))
    expect(again).toHaveLength(1)
  })

  it('notes, once, the same result coming back from different calls', () => {
    const guard = new LoopGuard()
    const notes: string[] = []
    for (let i = 0; i < 8; i++) notes.push(...guard.after('srv__eval', { script: `s${i}` }, '[]'))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatch(/returned the same result 4 times in a row/)
  })

  it('tells two long results apart by their end, not only by their first 20,000 characters', () => {
    // A page snapshot whose header and navigation stay put while the content at the
    // bottom changes: the page is changing, so the call is not a loop.
    const guard = new LoopGuard()
    const stable = 'navigation and page header\n'.repeat(1_000)
    expect(stable.length).toBeGreaterThan(20_000)
    for (let i = 1; i <= 15; i++) {
      expect(guard.before('srv__browser_snapshot', {})).toEqual({ kind: 'ok' })
      guard.after('srv__browser_snapshot', {}, `${stable}ticker ${i}`)
    }
  })
})

describe('looksLikeUnfinishedAnnouncement', () => {
  it.each([
    'I will now append the URLs to the file.',
    "Let me fetch the next page.",
    'Okay, now I will write the results.',
    'No more pausing. Appending all 61 verified URLs now, matching the existing format.',
    "Next, I'll write the file:",
    'Here are the items I found:'
  ])('flags: %s', (text) => {
    expect(looksLikeUnfinishedAnnouncement(text)).toBe(true)
  })

  it.each([
    'All 61 URLs were appended to Topic3.md.',
    'Done. Let me know if you need anything else.',
    "I'll be happy to help with more.",
    'I leave the formatting to you.',
    'Which of the two folders should I delete? I will wait for your answer.',
    'I will wait for your confirmation before deleting anything.',
    'I will need the API key to continue.',
    "I'm going to need clarification on the date format.",
    'I will now run the tests. Should I also update the changelog?',
    '',
    `${'A long, complete summary. '.repeat(60)}Now I will rest.`
  ])('does not flag: %s', (text) => {
    expect(looksLikeUnfinishedAnnouncement(text)).toBe(false)
  })
})

describe('the loop, when the model repeats itself', () => {
  it('stops the 28-identical-call loop seen in a real session: noted on the way, the twelfth not run', async () => {
    const script = 'return fetch("/missing").then((r) => r.status)'
    const h = harness({
      tools: [EVAL],
      callTool: async () => ({ text: '{ "status": 204 }', images: [] }),
      steps: [plan(['look for the image', 'in-progress']), ...Array.from({ length: 28 }, () => call('srv__eval', { script }))]
    })

    await h.run()

    expect(h.callTool).toHaveBeenCalledTimes(11)
    const results = h.history.filter((m) => m.role === 'tool').map((m) => m.content as string)
    expect(results[3]).toMatch(/identical arguments 3 times in a row/)
    expect(results.at(-1)).toMatch(/Not executed: eval was called with the same arguments 12 times in a row/)
    expect(h.done()).toMatchObject({ reason: 'repeat_guard' })
    // Every call, including the blocked one, has its result in the saved history
    // (the plan call has one too).
    expect(h.synced().filter((m) => m.role === 'tool')).toHaveLength(13)
  })

  it('answers the rest of a batch that hit the limit, without running it', async () => {
    const same = () => call('srv__eval', { script: 'x' })
    const h = harness({
      tools: [EVAL, READ],
      steps: [
        plan(['loop', 'in-progress']),
        ...Array.from({ length: 11 }, same),
        calls({ name: 'srv__eval', args: { script: 'x' } }, { name: 'srv__read', args: { path: 'a' } })
      ]
    })

    await h.run()

    expect(h.callTool).toHaveBeenCalledTimes(11)
    const results = h.history.filter((m) => m.role === 'tool').map((m) => m.content as string)
    expect(results.slice(-2).map((r) => r.startsWith('[Lemonade Stand note'))).toEqual([true, true])
    expect(h.done()).toMatchObject({ reason: 'repeat_guard' })
  })

  it('counts a call as the same when only the way an argument was typed differs', async () => {
    // A weak model sends the number as text; it is corrected before the call goes out,
    // and the guard has to see it as the call it is.
    const h = harness({
      tools: [READ],
      steps: [
        plan(['look', 'in-progress']),
        ...Array.from({ length: 20 }, () => call('srv__read', { path: 'a', max_length: '100' }))
      ]
    })

    await h.run()

    expect(h.callTool).toHaveBeenCalledTimes(11)
    expect(h.callTool).toHaveBeenCalledWith('srv__read', { path: 'a', max_length: 100 }, expect.anything())
    expect(h.done()).toMatchObject({ reason: 'repeat_guard' })
  })

  it('forgets the repetition once the user writes', async () => {
    let ctx!: ReturnType<typeof harness>
    const same = () => call('srv__eval', { script: 'x' })
    ctx = harness({
      tools: [EVAL],
      withInfluence: true,
      steps: [
        plan(['loop', 'in-progress']),
        ...Array.from({ length: 8 }, same),
        () => {
          ctx.influence.push({ id: 'u1', content: 'keep going, it is fine' }, 'step')
          return call('srv__eval', { script: 'x' })
        },
        ...Array.from({ length: 8 }, same),
        plan(['loop', 'completed']),
        say('finished')
      ]
    })

    await ctx.run()

    expect(ctx.done()).toMatchObject({ reason: 'final' })
    expect(ctx.callTool).toHaveBeenCalledTimes(17)
  })

  it('lets a page tool be called as often as the page keeps changing', async () => {
    let page = 0
    const h = harness({
      tools: [SNAPSHOT],
      callTool: async () => ({ text: `page ${page++}`, images: [] }),
      steps: [
        plan(['watch', 'in-progress']),
        ...Array.from({ length: 25 }, () => call('srv__browser_snapshot', {})),
        plan(['watch', 'completed']),
        say('seen')
      ]
    })

    await h.run()

    expect(h.callTool).toHaveBeenCalledTimes(25)
    expect(h.done()).toMatchObject({ reason: 'final' })
  })
})

describe('the loop, when the model announces instead of acting', () => {
  it('shows the announcement, asks once for the action, and carries on', async () => {
    // Seen in a real session: "Appending all 61 verified URLs now..." and then nothing.
    const h = harness({
      tools: [READ, WRITE],
      steps: [
        plan(['append the URLs', 'completed']),
        call('srv__read', { path: 'Topic3.md' }),
        say('No more pausing. Appending all 61 verified URLs now, matching the existing format.'),
        call('srv__write', { path: 'Topic3.md', content: '...' }),
        say('All 61 URLs are appended to Topic3.md.')
      ]
    })

    await h.run()

    expect(h.callTool.mock.calls.map((c) => c[0])).toEqual(['srv__read', 'srv__write'])
    expect(h.of('assistant_text').map((e) => e.text)).toEqual([
      'No more pausing. Appending all 61 verified URLs now, matching the existing format.',
      'All 61 URLs are appended to Topic3.md.'
    ])
    expect(h.notes()).toHaveLength(1)
    expect(h.notes()[0]).toMatch(/said what you would do next but did not call a tool/)
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('asks only once per turn, and never for a normal closing message', async () => {
    const twice = harness({
      tools: [READ],
      steps: [call('srv__read', { path: 'a' }), say('I will now continue.'), say("Let me do the next step.")]
    })
    const closing = harness({
      tools: [READ],
      steps: [call('srv__read', { path: 'a' }), say('Everything is written. Let me know if you want changes.')]
    })

    await twice.run()
    await closing.run()

    expect(twice.notes()).toHaveLength(1)
    expect(twice.of('assistant_text')).toHaveLength(2)
    expect(closing.notes()).toEqual([])
  })

  it('leaves a turn that did no work alone', async () => {
    const h = harness({ steps: [say("I'll write that for you.")] })

    await h.run()

    expect(h.notes()).toEqual([])
    expect(h.of('assistant_text')).toHaveLength(1)
  })
})
