import { describe, expect, it, vi } from 'vitest'
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import { compactConversation, findRequestIndex, RULES_PREFIX, SUMMARY_PREFIX } from '../src/main/agent/compaction'
import { isEmptyAssistant, sanitizeHistory, sanitizeInPlace } from '../src/main/agent/history'
import {
  boundToolResult,
  pruneToolResults,
  resolveResultCap,
  trimForStorage,
  trimMiddle
} from '../src/main/agent/tool-results'
import { renderTranscript } from '../src/main/lemonade/transcript'
import { buildRecipeAppendix } from '../src/shared/recipes'
import { PLAN_PIN_PREFIX } from '../src/shared/plan-pin'
import { READ, call, harness, plan, say } from './helpers/scripted-agent'

type Msg = ChatCompletionMessageParam

const user = (content: string): Msg => ({ role: 'user', content })
const assistantCalling = (id: string, name = 'srv__read', args = '{"path":"a"}'): Msg => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: args } }]
})
const result = (id: string, content: string): Msg => ({ role: 'tool', tool_call_id: id, content })

// One user request followed by `pairs` rounds of tool call and result: a single long
// agentic turn, with no user message after the first.
function longTurn(pairs: number, resultChars = 400): Msg[] {
  const messages: Msg[] = [user('do the whole job')]
  for (let i = 0; i < pairs; i++) {
    messages.push(assistantCalling(`c${i}`, 'srv__read', `{"path":"file-${i}"}`))
    messages.push(result(`c${i}`, `result ${i} ${'x'.repeat(resultChars)}`))
  }
  return messages
}

describe('boundToolResult', () => {
  it.each([
    [8_192, 9_828],
    [32_768, 16_000],
    [131_072, 32_000],
    [262_144, 64_000],
    [0, 16_000],
    [1_000, 2_000]
  ])('sizes the cap for a %d-token window as %d characters', (window, cap) => {
    expect(resolveResultCap(window)).toBe(cap)
  })

  it('follows an override, and 0 turns the cap off', () => {
    expect(resolveResultCap(32_768, 5_000)).toBe(5_000)
    expect(resolveResultCap(32_768, 0)).toBe(Number.POSITIVE_INFINITY)
  })

  it('leaves a small result alone', () => {
    expect(boundToolResult('short', 100)).toEqual({ text: 'short', truncated: false, omitted: 0 })
  })

  it('keeps the start and the end, and says how much was left out', () => {
    const text = `HEAD${'m'.repeat(50_000)}TAIL`
    const bounded = boundToolResult(text, 2_000)
    expect(bounded.truncated).toBe(true)
    expect(bounded.text.length).toBeLessThanOrEqual(2_100)
    expect(bounded.text.startsWith('HEAD')).toBe(true)
    expect(bounded.text.endsWith('TAIL')).toBe(true)
    expect(bounded.text).toContain(`${bounded.omitted} characters omitted from the middle`)
    expect(bounded.omitted).toBeGreaterThan(47_000)
  })

  it('never cuts a character in half', () => {
    const emoji = '😀'.repeat(5_000)
    const bounded = boundToolResult(emoji, 1_001)
    expect(bounded.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
    expect(bounded.text).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/)
  })

  it('trims the middle of a long text to its first and last characters', () => {
    const trimmed = trimMiddle(`A${'b'.repeat(10_000)}Z`, 100)
    expect(trimmed.startsWith('Ab')).toBe(true)
    expect(trimmed.endsWith('bZ')).toBe(true)
    expect(trimmed).toMatch(/characters trimmed to save context/)
    expect(trimMiddle('short', 100)).toBe('short')
  })
})

describe('pruneToolResults', () => {
  // Five rounds: the oldest two are outside the three most recent assistant turns.
  const conversation = (): Msg[] => {
    const messages: Msg[] = [user('go')]
    for (let i = 0; i < 5; i++) {
      messages.push(assistantCalling(`c${i}`, 'srv__read', `{"path":"${i}"}`), result(`c${i}`, `R${i}${'x'.repeat(9_999)}`))
    }
    return messages
  }
  const contentOf = (messages: Msg[], i: number): string => (messages[i] as { content: string }).content

  it('does nothing while the request is small', () => {
    const messages = conversation()
    const before = JSON.stringify(messages)
    expect(pruneToolResults(messages, { budgetTokens: 100_000, usedTokens: 10_000 })).toEqual({
      softTrimmed: 0,
      cleared: 0,
      savedChars: 0
    })
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('trims old long results, keeps the latest three turns whole, and is idempotent', () => {
    const messages = conversation()
    const first = pruneToolResults(messages, { budgetTokens: 100_000, usedTokens: 35_000 })

    expect(first.softTrimmed).toBe(2)
    expect(first.cleared).toBe(0)
    expect(contentOf(messages, 2).length).toBeLessThan(3_200)
    expect(contentOf(messages, 2).startsWith('R0')).toBe(true)
    expect(contentOf(messages, 6).length).toBe(10_001)
    expect(contentOf(messages, 10).length).toBe(10_001)

    expect(pruneToolResults(messages, { budgetTokens: 100_000, usedTokens: 35_000 }).softTrimmed).toBe(0)
  })

  it('clears the oldest results, naming the tool, once the request is half the budget', () => {
    const messages = conversation()
    const out = pruneToolResults(messages, {
      budgetTokens: 20_000,
      usedTokens: 19_000,
      hardMinChars: 100
    })

    expect(out.cleared).toBeGreaterThan(0)
    expect(contentOf(messages, 2)).toMatch(/^\[Old tool result cleared: srv__read returned \d+ characters\]$/)
    expect(contentOf(messages, 10).length).toBe(10_001)
  })

  it('clears even a small request when the server has already refused it', () => {
    const messages = conversation()
    const out = pruneToolResults(messages, { budgetTokens: 100_000, usedTokens: 90_000, force: true })
    expect(out.cleared + out.softTrimmed).toBeGreaterThan(0)
    expect(contentOf(messages, 2)).toMatch(/^\[Old tool result cleared/)
  })

  it('leaves what is not a tool result alone', () => {
    const messages = conversation()
    const users = messages.filter((m) => m.role !== 'tool').map((m) => JSON.stringify(m))
    pruneToolResults(messages, { budgetTokens: 1_000, usedTokens: 900, force: true })
    expect(messages.filter((m) => m.role !== 'tool').map((m) => JSON.stringify(m))).toEqual(users)
  })

  it('trims old results in a copy meant for saving, and leaves the latest whole', () => {
    const messages = conversation()
    const stored = trimForStorage(messages)
    expect((stored[2] as { content: string }).content.length).toBeLessThan(3_200)
    expect((stored[10] as { content: string }).content.length).toBe(10_001)
    expect((messages[2] as { content: string }).content.length).toBe(10_001)
  })
})

describe('sanitizeHistory', () => {
  it('drops an empty assistant message but keeps a tool-calling one with no text', () => {
    const input: Msg[] = [
      user('a'),
      { role: 'assistant', content: '' },
      { role: 'assistant', content: '  \n ' },
      { role: 'assistant', content: null },
      assistantCalling('c1'),
      result('c1', 'ok'),
      { role: 'assistant', content: 'done' }
    ]
    const out = sanitizeHistory(input)
    expect(out.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(out.dropped).toBe(3)
    expect(isEmptyAssistant({ role: 'assistant', content: '' })).toBe(true)
    expect(isEmptyAssistant(assistantCalling('c1'))).toBe(false)
  })

  it('answers a tool call that never returned, right after its assistant message', () => {
    const out = sanitizeHistory([user('a'), assistantCalling('c1'), user('continue')])
    expect(out.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user'])
    expect((out.messages[2] as { content: string }).content).toMatch(/interrupted before this tool call returned/)
    expect(out.synthesized).toBe(1)
  })

  it('drops a result that answers no call, and a second answer to the same call', () => {
    const out = sanitizeHistory([
      user('a'),
      result('ghost', 'orphan'),
      assistantCalling('c1'),
      result('c1', 'first'),
      result('c1', 'again')
    ])
    expect(out.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(out.dropped).toBe(2)
  })

  it('strips leftover reasoning and an empty tool_calls list', () => {
    const dirty = { role: 'assistant', content: 'hi', reasoning_content: 'thoughts', reasoning: 'more', tool_calls: [] } as Msg
    const out = sanitizeHistory([user('a'), dirty])
    expect(out.messages[1]).toEqual({ role: 'assistant', content: 'hi' })
    expect(out.stripped).toBe(1)
  })

  it('does not touch its input, and sanitizeInPlace only rewrites when something was wrong', () => {
    const input: Msg[] = [user('a'), { role: 'assistant', content: '' }]
    sanitizeHistory(input)
    expect(input).toHaveLength(2)

    const clean: Msg[] = [user('a'), { role: 'assistant', content: 'b' }]
    const same = clean[1]
    sanitizeInPlace(clean)
    expect(clean[1]).toBe(same)
    sanitizeInPlace(input)
    expect(input).toHaveLength(1)
  })
})

describe('renderTranscript', () => {
  it('names every tool call with its arguments, and each result with its tool', () => {
    const text = renderTranscript(
      [user('read it'), assistantCalling('c1', 'srv__read', '{"path":"notes.md"}'), result('c1', 'file text')],
      { maxChars: 10_000 }
    )
    expect(text).toContain('USER: read it')
    expect(text).toContain('ASSISTANT CALLED srv__read({"path":"notes.md"})')
    expect(text).toContain('TOOL RESULT (srv__read): file text')
  })

  it('shortens long results and arguments, and leaves the recipe text out', () => {
    const request = `do it${buildRecipeAppendix([{ name: 'Extract', body: 'secret steps' }])}`
    const text = renderTranscript(
      [user(request), assistantCalling('c1', 'srv__write', `{"content":"${'a'.repeat(5_000)}"}`), result('c1', 'r'.repeat(9_000))],
      { maxChars: 50_000 }
    )
    expect(text).toContain('Recipe instructions attached: Extract; kept separately')
    expect(text).not.toContain('secret steps')
    expect(text.length).toBeLessThan(3_500)
  })

  it('fits a budget by leaving out the oldest messages', () => {
    const messages = Array.from({ length: 50 }, (_, i) => user(`message number ${i} ${'.'.repeat(200)}`))
    const text = renderTranscript(messages, { maxChars: 3_000 })
    expect(text.length).toBeLessThanOrEqual(3_100)
    expect(text).toMatch(/^\[\d+ earlier messages left out\]/)
    expect(text).toContain('message number 49')
    expect(text).not.toContain('message number 0 ')
  })
})

describe('compactConversation', () => {
  const deps = (summary = 'SUMMARY') => ({ summarize: vi.fn(async (_m: Msg[], _p: string) => summary) })

  it('folds one long turn that has no user message after the first, which could never be compacted before', async () => {
    const messages = longTurn(40)
    const d = deps()

    const folded = await compactConversation(messages, d, { budgetTokens: 2_000 })

    expect(folded).toBe(true)
    expect(messages[0]).toEqual({ role: 'system', content: `${SUMMARY_PREFIX}\nSUMMARY` })
    // The request is still there, word for word, so the conversation has a user message.
    expect(messages[1]).toEqual(user('do the whole job'))
    expect(messages.length).toBeLessThan(25)
    expect(messages.at(-1)!.role).toBe('tool')
    // The kept messages start at a tool call, never at a result without its call.
    expect(messages[2].role).toBe('assistant')
    const check = sanitizeHistory(messages)
    expect(check.dropped).toBe(0)
    expect(check.synthesized).toBe(0)
    // The summarizer was given what was folded, and only that.
    const folded_ = d.summarize.mock.calls[0][0]
    expect(folded_[0]).toEqual(user('do the whole job'))
    expect(folded_.length + messages.length - 2).toBe(81)
  })

  it('keeps a reply together with the question it answers when the cut falls between them', async () => {
    const messages: Msg[] = []
    for (let i = 1; i <= 6; i++) {
      messages.push(user(`question ${i}`), { role: 'assistant', content: `answer ${i} ${'x'.repeat(2_000)}` })
    }
    messages.push(user('question 7'))

    const folded = await compactConversation(messages, deps(), { budgetTokens: 4_000 })

    expect(folded).toBe(true)
    expect(messages[0].role).toBe('system')
    expect(messages[1]).toEqual(user('question 4'))
    expect(messages[2].role).toBe('assistant')
    expect(messages.at(-1)).toEqual(user('question 7'))
  })

  it('keeps the system prompt first and folds a previous summary into the new one', async () => {
    const messages: Msg[] = [
      { role: 'system', content: 'BASE PROMPT' },
      { role: 'system', content: `${SUMMARY_PREFIX}\nOLD SUMMARY` },
      ...longTurn(30)
    ]
    const d = deps('NEW SUMMARY')

    await compactConversation(messages, d, { budgetTokens: 2_000 })

    expect(d.summarize.mock.calls[0][1]).toBe('OLD SUMMARY')
    expect(messages[0]).toEqual({ role: 'system', content: 'BASE PROMPT' })
    expect(messages.filter((m) => typeof m.content === 'string' && m.content.startsWith(SUMMARY_PREFIX))).toHaveLength(1)
    expect(messages[1].content).toContain('NEW SUMMARY')
  })

  it('keeps the live plan in front of the model', async () => {
    const messages = longTurn(30)
    await compactConversation(messages, deps(), {
      budgetTokens: 2_000,
      plan: [
        { title: 'read the files', status: 'completed' },
        { title: 'write the report', status: 'in-progress' }
      ]
    })
    const pin = messages.find((m) => typeof m.content === 'string' && m.content.startsWith(PLAN_PIN_PREFIX))
    expect(pin?.content).toContain('[x] read the files\n[~] write the report')
  })

  it('keeps the request word for word with its recipe attached, through two compactions', async () => {
    const request = `extract the questions${buildRecipeAppendix([{ name: 'Extract', body: 'If extraction fails write "couldn\'t extract".' }])}`
    const messages: Msg[] = [user(request), ...longTurn(40).slice(1)]

    await compactConversation(messages, deps(), { budgetTokens: 2_000 })
    expect(messages[1]).toEqual(user(request))
    for (let i = 100; i < 140; i++) messages.push(assistantCalling(`d${i}`), result(`d${i}`, `late ${'y'.repeat(400)}`))
    await compactConversation(messages, deps(), { budgetTokens: 2_000 })

    expect(messages.filter((m) => m.role === 'user')).toEqual([user(request)])
    expect(JSON.stringify(messages)).toContain("couldn't extract")
  })

  it('pins recipes from folded messages, and carries them through later compactions', async () => {
    const withRecipe = `first request${buildRecipeAppendix([{ name: 'Extract', body: 'Rule: skip what fails and go on.' }])}`
    const messages: Msg[] = [user(withRecipe), assistantCalling('a0'), result('a0', 'ok'), user('now the second job'), ...longTurn(40).slice(1)]

    await compactConversation(messages, deps(), { budgetTokens: 2_000 })
    const pinned = messages.find((m) => typeof m.content === 'string' && m.content.startsWith(RULES_PREFIX))
    expect(pinned?.content).toContain('### Recipe: Extract\nRule: skip what fails and go on.')
    expect(messages.find((m) => m.role === 'user')).toEqual(user('now the second job'))

    for (let i = 100; i < 140; i++) messages.push(assistantCalling(`d${i}`), result(`d${i}`, `late ${'y'.repeat(400)}`))
    await compactConversation(messages, deps(), { budgetTokens: 2_000 })
    const again = messages.filter((m) => typeof m.content === 'string' && m.content.startsWith(RULES_PREFIX))
    expect(again).toHaveLength(1)
    expect(again[0].content).toContain('Rule: skip what fails and go on.')
  })

  it('keeps the newest recipes when the pin is full, and counts an updated recipe as the newest', async () => {
    // Beta and Gamma are already pinned. The user then attached an edited Beta and a
    // new Delta; room is left for two of the three. Gamma, the one not touched since,
    // is the one to let go.
    const alreadyPinned: Msg = {
      role: 'system',
      content: `${RULES_PREFIX}\n\n### Recipe: Beta\n${'b'.repeat(15_000)}\n\n### Recipe: Gamma\n${'g'.repeat(15_000)}`
    }
    const earlier = user(
      `an earlier request${buildRecipeAppendix([
        { name: 'Beta', body: `edited ${'B'.repeat(15_000)}` },
        { name: 'Delta', body: 'd'.repeat(15_000) }
      ])}`
    )
    const messages: Msg[] = [alreadyPinned, earlier, assistantCalling('a0'), result('a0', 'ok'), user('the current job'), ...longTurn(40).slice(1)]

    await compactConversation(messages, deps(), { budgetTokens: 2_000 })

    const pinned = messages.find((m) => typeof m.content === 'string' && m.content.startsWith(RULES_PREFIX))!
    expect(pinned.content).toContain('### Recipe: Delta')
    expect(pinned.content).toContain(`### Recipe: Beta\nedited ${'B'.repeat(15_000)}`)
    expect(pinned.content).not.toContain('### Recipe: Gamma')
  })

  it("does not take the app's own note for the user's request", async () => {
    const messages = [...longTurn(30), user('[Lemonade Stand note, not from the user] Keep going.')]
    expect(findRequestIndex(messages)).toBe(0)
    await compactConversation(messages, deps(), { budgetTokens: 2_000 })
    expect(messages[1]).toEqual(user('do the whole job'))
  })

  it('folds less when asked to be aggressive about the opposite: the server refused the prompt', async () => {
    const normal = longTurn(40)
    const aggressive = longTurn(40)
    await compactConversation(normal, deps(), { budgetTokens: 4_000 })
    await compactConversation(aggressive, deps(), { budgetTokens: 4_000, aggressive: true })
    expect(aggressive.length).toBeLessThan(normal.length)
  })

  it('leaves a short conversation alone unless forced, and then folds the older part', async () => {
    const reply = (text: string): Msg => ({ role: 'assistant', content: `${text} ${'x'.repeat(1_200)}` })
    const short: Msg[] = [user('one'), reply('a'), user('two'), reply('b'), user('three'), reply('c'), user('four')]
    const untouched = [...short]
    expect(await compactConversation(untouched, deps(), { budgetTokens: 10_000 })).toBe(false)
    expect(untouched).toEqual(short)

    const forced = [...short]
    expect(await compactConversation(forced, deps(), { budgetTokens: 10_000, force: true })).toBe(true)
    expect(forced[0].role).toBe('system')
    expect(forced.at(-1)).toEqual(user('four'))
  })

  it('does not fold when the only older message is the request, which is kept word for word anyway', async () => {
    // One big tool result: there is nothing before it to summarize but the request.
    const messages: Msg[] = [user('do the job'), assistantCalling('c0'), result('c0', 'x'.repeat(9_000))]
    const before = JSON.stringify(messages)
    const d = deps()

    expect(await compactConversation(messages, d, { budgetTokens: 6_000 })).toBe(false)
    expect(await compactConversation(messages, d, { budgetTokens: 6_000, aggressive: true, force: true })).toBe(false)

    expect(d.summarize).not.toHaveBeenCalled()
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('does not fold when the summary would not make the conversation smaller', async () => {
    const messages = longTurn(20, 100)
    const before = JSON.stringify(messages)
    const d = deps('s'.repeat(6_000))

    expect(await compactConversation(messages, d, { budgetTokens: 1_800 })).toBe(false)

    expect(d.summarize).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('keeps less verbatim when the tool definitions already take most of the window', async () => {
    const roomy = longTurn(40)
    const tight = longTurn(40)
    await compactConversation(roomy, deps(), { budgetTokens: 4_000 })
    await compactConversation(tight, deps(), { budgetTokens: 4_000, overheadTokens: 3_000 })
    expect(tight.length).toBeLessThan(roomy.length)
  })

  it('pins a recipe longer than the old limit, and the small ones with it, rather than none', async () => {
    const long = 'z'.repeat(20_000)
    const withRecipes = `first request${buildRecipeAppendix([
      { name: 'Small', body: 'Always answer in French.' },
      { name: 'Long', body: long }
    ])}`
    const messages: Msg[] = [user(withRecipes), assistantCalling('a0'), result('a0', 'ok'), user('now the second job'), ...longTurn(40).slice(1)]

    await compactConversation(messages, deps(), { budgetTokens: 2_000 })

    const pinned = messages.find((m) => typeof m.content === 'string' && m.content.startsWith(RULES_PREFIX))
    expect(pinned?.content).toContain('### Recipe: Small\nAlways answer in French.')
    expect(pinned?.content).toContain(long)
  })

  it('changes nothing when the summary cannot be produced', async () => {
    const failing = longTurn(30)
    const before = JSON.stringify(failing)
    expect(await compactConversation(failing, { summarize: async () => { throw new Error('offline') } }, { budgetTokens: 2_000 })).toBe(false)
    expect(await compactConversation(failing, { summarize: async () => '   ' }, { budgetTokens: 2_000 })).toBe(false)
    expect(JSON.stringify(failing)).toBe(before)
  })
})

describe('compaction inside a running turn', () => {
  // A request whose size follows the conversation, like the real estimate does.
  const sizeOf = (messages: unknown[]): number => Math.ceil(JSON.stringify(messages).length / 4)

  it('trims and folds a turn that outgrew the window, and the model carries on from the request', async () => {
    const h = harness({
      tools: [READ],
      contextSize: 3_000,
      compactThreshold: 0.85,
      estimatedTokens: sizeOf,
      callTool: async () => ({ text: 'r'.repeat(1_200), images: [] }),
      steps: [
        plan(['read everything', 'in-progress']),
        ...Array.from({ length: 10 }, (_, i) => call('srv__read', { path: `file-${i}` })),
        plan(['read everything', 'completed']),
        say('read it all')
      ]
    })

    await h.run()

    expect(h.summarize).toHaveBeenCalled()
    expect(h.of('history_compacted').length).toBeGreaterThan(0)
    expect(h.done()).toMatchObject({ reason: 'final', stats: { compactions: expect.any(Number) } })
    expect(h.done().stats!.compactions).toBeGreaterThan(0)
    // After a fold the next request opens with the summary and then the user's request.
    const afterFold = h.requests.find((r) => JSON.stringify(r.messages[0]).includes(SUMMARY_PREFIX))!
    expect(afterFold.messages[0]).toMatchObject({ role: 'system' })
    expect(afterFold.messages.find((m) => m.role === 'user')).toMatchObject({ content: 'go' })
  })

  it('does not spend model calls folding a turn whose only older message is the request', async () => {
    const h = harness({
      tools: [READ],
      contextSize: 7_000,
      compactThreshold: 0.85,
      // The prompt and the tool definitions already take most of a small window.
      estimatedTokens: (m) => 3_500 + sizeOf(m),
      callTool: async () => ({ text: 'r'.repeat(9_000), images: [] }),
      steps: [call('srv__read', { path: 'big' }), say('read it')]
    })

    await h.run()

    expect(h.summarize).not.toHaveBeenCalled()
    expect(h.of('history_compacted')).toEqual([])
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('trims old tool output once the request passes 30% of the budget, long before it is nearly full', async () => {
    const h = harness({
      tools: [READ],
      contextSize: 40_000,
      compactThreshold: 0.85,
      estimatedTokens: sizeOf,
      callTool: async () => ({ text: 'r'.repeat(6_000), images: [] }),
      steps: [
        plan(['read everything', 'in-progress']),
        ...Array.from({ length: 12 }, (_, i) => call('srv__read', { path: `file-${i}` })),
        plan(['read everything', 'completed']),
        say('read it all')
      ]
    })

    await h.run()

    const results = h.requests.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => m.content as string)
    const reads = results.filter((text) => text.startsWith('r'))
    expect(reads.filter((text) => text.includes('characters trimmed to save context')).length).toBeGreaterThan(0)
    // The results the model is working with (the last three assistant turns, one of
    // them the closing plan call) stay whole, and no model call was needed.
    expect(reads.slice(-2).every((text) => text.length >= 6_000)).toBe(true)
    expect(h.summarize).not.toHaveBeenCalled()
    expect(h.of('history_compacted')).toEqual([])
  })

  it('clears the oldest tool output outright from 50% of the budget, when trimming alone is not enough', async () => {
    const h = harness({
      tools: [READ],
      contextSize: 40_000,
      compactThreshold: 0.85,
      estimatedTokens: sizeOf,
      callTool: async () => ({ text: 'r'.repeat(12_000), images: [] }),
      steps: [
        plan(['read everything', 'in-progress']),
        ...Array.from({ length: 24 }, (_, i) => call('srv__read', { path: `file-${i}` })),
        plan(['read everything', 'completed']),
        say('read it all')
      ]
    })

    await h.run()

    const reads = h.requests
      .at(-1)!
      .messages.filter((m) => m.role === 'tool')
      .map((m) => m.content as string)
      .filter((text) => text.startsWith('r') || text.startsWith('[Old tool result cleared: srv__read'))
    // The oldest are cleared outright (the placeholder says what was there), the
    // ones after them trimmed, and the latest still whole.
    expect(reads.filter((text) => text.startsWith('[Old tool result cleared: srv__read returned')).length).toBeGreaterThan(0)
    expect(reads.filter((text) => text.includes('characters trimmed to save context')).length).toBeGreaterThan(0)
    expect(reads.slice(-2).every((text) => text.length >= 12_000)).toBe(true)
    expect(h.summarize).not.toHaveBeenCalled()
  })

  it('leaves old tool output alone while the request is still small', async () => {
    const h = harness({
      tools: [READ],
      contextSize: 400_000,
      compactThreshold: 0.85,
      estimatedTokens: sizeOf,
      callTool: async () => ({ text: 'r'.repeat(6_000), images: [] }),
      steps: [
        plan(['read everything', 'in-progress']),
        ...Array.from({ length: 12 }, (_, i) => call('srv__read', { path: `file-${i}` })),
        plan(['read everything', 'completed']),
        say('read it all')
      ]
    })

    await h.run()

    const results = h.requests.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => m.content as string)
    expect(results.some((text) => text.includes('trimmed to save context'))).toBe(false)
  })

  it('does not fold anything while the request fits', async () => {
    const h = harness({ tools: [READ], compactThreshold: 0.85, steps: [call('srv__read', { path: 'a' }), say('ok')] })
    await h.run()
    expect(h.summarize).not.toHaveBeenCalled()
    expect(h.of('history_compacted')).toEqual([])
  })
})

describe('the share of the window the prompt and tool definitions take', () => {
  const usage = (contextSize: number, toolDefinitions: number): Record<string, unknown> => ({
    contextSize,
    categories: { systemInstructions: 0, toolDefinitions, messages: 0, toolResults: 0, other: 0 }
  })
  const notices = (h: ReturnType<typeof harness>): string[] => h.of('agent_notice').map((e) => e.text)

  it('warns once, with the two ways out, when they fill more than 40% of the window', async () => {
    const h = harness({ systemPrompt: 'x'.repeat(2_000), steps: [say('one'), say('two')] })
    h.lemonade.contextBreakdown.mockResolvedValue(usage(8_192, 3_000))

    await h.run()
    await h.run()

    expect(notices(h)).toHaveLength(1)
    expect(notices(h)[0]).toMatch(/about 43% of the model's 8.192-token context window/)
    expect(notices(h)[0]).toMatch(/Raise the context size.*disable tool servers/)
  })

  it('stays quiet when they leave room', async () => {
    const h = harness({ systemPrompt: 'x'.repeat(2_000), steps: [say('ok')] })
    h.lemonade.contextBreakdown.mockResolvedValue(usage(8_192, 1_000))

    await h.run()

    expect(notices(h)).toEqual([])
  })

  it('warns again when the window changes and is still too small for them', async () => {
    const h = harness({ steps: [say('one'), say('two'), say('three')] })

    h.lemonade.contextBreakdown.mockResolvedValue(usage(8_192, 4_000))
    await h.run()
    await h.run()
    h.lemonade.contextBreakdown.mockResolvedValue(usage(4_096, 4_000))
    await h.run()

    expect(notices(h)).toHaveLength(2)
  })
})
