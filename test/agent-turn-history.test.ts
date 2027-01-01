import { describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { BASE_PROMPT_PREFIX } from '../src/main/agent/prompt'
import { renderPlanPin } from '../src/shared/plan-pin'
import type { ChatMessage } from '../src/shared/types'
import { READ, call, calls, harness, plan, say, tool } from './helpers/scripted-agent'

describe('the history a turn leaves behind', () => {
  it.each([
    { path: 'report.md', title: 'Files saved', folder: undefined },
    { path: resolve('reports', 'report.md'), title: 'Files saved to reports', folder: resolve('reports') }
  ])('only links to the save folder when the tool returns an absolute path ($path)', async ({ path, title, folder }) => {
    const write = 'srv__write_file'
    const h = harness({
      tools: [tool(write, { path: { type: 'string' } }, ['path'])],
      callTool: async () => ({ text: `Successfully wrote to ${path}`, images: [] }),
      steps: [call(write, { path }), say('Done.')]
    })
    await h.run()

    const notes = h.of('napkin_show')
    expect(notes).toHaveLength(1)
    expect(notes[0].napkin.title).toBe(title)
    expect(notes[0].napkin.folderPath).toBe(folder)
  })

  it('checkpoints each completed result before the next model request', async () => {
    const checkpoints: ChatMessage[][] = []
    const h = harness({
      tools: [READ],
      readOnly: ['srv__read'],
      callTool: async (_name, args) => ({ text: `read ${args.path}`, images: [] }),
      steps: [calls({ name: 'srv__read', args: { path: 'a' } }, { name: 'srv__read', args: { path: 'b' } }), say('Done.')]
    })
    await h.run((history) => checkpoints.push(history))
    const results = checkpoints.map((history) => history.filter((message) => message.role === 'tool').map((message) => message.content))
    expect(results).toEqual([
      ['read a', expect.stringContaining('interrupted before this tool call returned')],
      ['read a', 'read b']
    ])
    expect(h.synced().at(-1)).toEqual({ role: 'assistant', content: 'Done.' })
  })

  it('keeps every tool call and result, and not the app prompt', async () => {
    const h = harness({
      systemPrompt: 'BASE PROMPT',
      tools: [READ],
      callTool: async () => ({ text: 'file contents', images: [] }),
      steps: [call('srv__read', { path: 'a.md' }), say('I read it.')]
    })

    await h.run()

    expect(h.synced().map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(h.synced()[1].tool_calls).toBeDefined()
    expect(h.synced()[2].content).toBe('file contents')
    expect(h.synced().some((m) => m.role === 'system')).toBe(false)
    // The model itself still got the prompt, as the first message.
    expect(h.requests[0].messages[0]).toEqual({ role: 'system', content: 'BASE PROMPT' })
  })

  it('is sent once, after the last reply and before the turn is closed', async () => {
    const h = harness({ steps: [say('hello')] })

    await h.run()

    const kinds = h.events.map((e) => e.type)
    expect(kinds.filter((k) => k === 'history_sync')).toHaveLength(1)
    expect(kinds.indexOf('history_sync')).toBeGreaterThan(kinds.indexOf('assistant_text'))
    expect(kinds.at(-1)).toBe('done')
    expect(kinds.at(-2)).toBe('history_sync')
  })

  it('gives the next turn what the last one did, so "continue" has something to continue from', async () => {
    const first = harness({
      tools: [READ],
      callTool: async () => ({ text: 'the page said: PASSWORD-HINT', images: [] }),
      steps: [call('srv__read', { path: 'a' }), say('Found something.')]
    })
    await first.run()

    const second = harness({
      history: [...first.synced(), { role: 'user', content: 'what did it say?' }],
      steps: [say('It said PASSWORD-HINT.')]
    })
    await second.run()

    expect(JSON.stringify(second.requests[0].messages)).toContain('PASSWORD-HINT')
    expect(second.requests[0].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user'])
  })

  it('trims old tool output when saving, and keeps the latest results whole', async () => {
    const h = harness({
      tools: [READ],
      callTool: async () => ({ text: 'z'.repeat(8_000), images: [] }),
      steps: [
        plan(['read five files', 'in-progress']),
        ...Array.from({ length: 5 }, (_, i) => call('srv__read', { path: `f${i}` })),
        plan(['read five files', 'completed']),
        say('done')
      ]
    })

    await h.run()

    // The three latest assistant turns are the closing reply, the closing plan call and
    // the last read, so only the last read's result is still whole.
    const reads = h.synced().filter((m) => m.role === 'tool' && (m.content as string).startsWith('z'))
    expect(reads.map((m) => (m.content as string).length > 3_500)).toEqual([false, false, false, false, true])
  })

  it('never saves an empty assistant message or an unanswered tool call', async () => {
    const h = harness({
      history: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: '' },
        { role: 'assistant', content: null as unknown as string, tool_calls: [{ id: 'lost', type: 'function', function: { name: 'x', arguments: '{}' } }] },
        { role: 'user', content: 'second' }
      ],
      steps: [say('ok')]
    })

    await h.run()

    const roles = h.synced().map((m) => m.role)
    expect(roles).toEqual(['user', 'assistant', 'tool', 'user', 'assistant'])
    expect(h.synced()[2].content).toMatch(/interrupted before this tool call returned/)
  })

  describe('inline images in a reply', () => {
    // A model that pastes the picture into its reply instead of using the napkin tool.
    const blob = 'A'.repeat(40_000)
    const picture = `![chart](data:image/png;base64,${blob})`

    const savedText = (h: ReturnType<typeof harness>): string => JSON.stringify(h.synced())

    it('are lifted onto the napkin and left out of what is saved, as out of what is shown', async () => {
      const h = harness({ steps: [say(`Here is the chart ${picture} as you asked.`)] })

      await h.run()

      expect(h.of('napkin_show')).toHaveLength(1)
      expect(h.of('assistant_text')[0].text).not.toContain('base64')
      expect(savedText(h)).not.toContain('A'.repeat(100))
      expect(savedText(h).length).toBeLessThan(500)
      // So the next request stays small.
      expect(JSON.stringify(h.history).length).toBeLessThan(500)
    })

    it('are left out of a reply that was cut off at the output limit', async () => {
      const h = harness({ steps: [{ content: `Here is the chart ${picture} and then`, finish: 'length' }] })

      await h.run()

      expect(h.done()).toMatchObject({ reason: 'length' })
      expect(h.of('napkin_show')).toHaveLength(1)
      expect(savedText(h)).not.toContain('A'.repeat(100))
    })

    it('are left out of an announcement that is shown before the model is asked to act', async () => {
      const h = harness({
        tools: [READ],
        steps: [
          call('srv__read', { path: 'a' }),
          say(`Here is the chart ${picture}. I will now write the file.`),
          say('Done.')
        ]
      })

      await h.run()

      // The announcement was shown and answered with a note: this is that path.
      expect(h.notes().some((t) => /said what you would do next/.test(t))).toBe(true)
      expect(h.of('napkin_show')).toHaveLength(1)
      expect(h.of('assistant_text').every((e) => !e.text.includes('base64'))).toBe(true)
      expect(savedText(h)).not.toContain('A'.repeat(100))
      expect(JSON.stringify(h.history).length).toBeLessThan(2_000)
    })

    it('are left out of the text the model writes next to a tool call', async () => {
      const h = harness({
        tools: [READ],
        steps: [{ content: `Reading it. ${picture}`, calls: [{ name: 'srv__read', args: { path: 'a' } }] }, say('Done.')]
      })

      await h.run()

      expect(savedText(h)).not.toContain('A'.repeat(100))
    })
  })
})

describe('a turn whose setup fails', () => {
  it('carries on without the environment block when it cannot be built', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = harness({
      systemPrompt: 'BASE PROMPT',
      agentOptions: {
        environment: () => {
          throw new Error('roots unavailable')
        }
      },
      steps: [say('ok')]
    })

    await h.run()

    expect(h.requests[0].messages[0]).toEqual({ role: 'system', content: 'BASE PROMPT' })
    expect(h.done()).toMatchObject({ reason: 'final' })
    warn.mockRestore()
  })

  it('ends with an error and a reason, not an exception, when the history cannot be read', async () => {
    const unreadable = {} as ChatMessage
    Object.defineProperty(unreadable, 'role', {
      get() {
        throw new Error('unreadable message')
      }
    })
    const h = harness({ history: [{ role: 'user', content: 'first' }, unreadable], steps: [say('never asked')] })

    await expect(h.run()).resolves.toBeUndefined()

    expect(h.of('error')[0].message).toMatch(/unreadable message/)
    expect(h.done()).toMatchObject({ reason: 'error' })
    expect(h.chat).not.toHaveBeenCalled()
  })

  it('still ends with its reason when the history to save cannot be built', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = harness({ steps: [say('All done.')] })
    ;(h.agent as unknown as { syncMessages: () => never }).syncMessages = () => {
      throw new Error('cannot build the history')
    }

    await h.run()

    expect(h.of('history_sync')).toEqual([])
    expect(h.done()).toMatchObject({ reason: 'final' })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('the system prompt', () => {
  it('is put first every turn, with the environment the agent works in', async () => {
    const h = harness({
      systemPrompt: `${BASE_PROMPT_PREFIX} v2`,
      agentOptions: { environment: () => '## Environment\n- Today is Sunday, 2026-12-20.' },
      steps: [say('hi')]
    })

    await h.run()

    expect(h.requests[0].messages[0]).toEqual({
      role: 'system',
      content: `${BASE_PROMPT_PREFIX} v2\n\n## Environment\n- Today is Sunday, 2026-12-20.`
    })
    expect(h.agent.currentSystemPrompt()).toContain('Today is Sunday')
  })

  it('replaces a copy of an older prompt that an old version saved into the conversation', async () => {
    const h = harness({
      systemPrompt: `${BASE_PROMPT_PREFIX} NEW`,
      history: [
        { role: 'system', content: `${BASE_PROMPT_PREFIX} OLD wording from last month` },
        { role: 'system', content: 'Summary of the conversation so far:\nthe user wants X' },
        { role: 'user', content: 'continue' }
      ],
      steps: [say('ok')]
    })

    await h.run()

    const systems = h.requests[0].messages.filter((m) => m.role === 'system')
    expect(systems).toHaveLength(2)
    expect(systems[0].content).toBe(`${BASE_PROMPT_PREFIX} NEW`)
    expect(JSON.stringify(h.synced())).not.toContain('OLD wording')
    expect(JSON.stringify(h.synced())).toContain('the user wants X')
  })

  it('sends no prompt at all when none is configured', async () => {
    const h = harness({ systemPrompt: '', agentOptions: { environment: () => 'env' }, steps: [say('ok')] })
    await h.run()
    expect(h.requests[0].messages.some((m) => m.role === 'system')).toBe(false)
  })

  it('is left out of a history the renderer is asked to adopt after a compaction', async () => {
    const h = harness({
      systemPrompt: 'BASE PROMPT',
      tools: [READ],
      contextSize: 3_000,
      compactThreshold: 0.85,
      estimatedTokens: (m) => Math.ceil(JSON.stringify(m).length / 4),
      callTool: async () => ({ text: 'r'.repeat(1_200), images: [] }),
      steps: [
        plan(['read', 'in-progress']),
        ...Array.from({ length: 8 }, (_, i) => call('srv__read', { path: `f${i}` })),
        plan(['read', 'completed']),
        say('done')
      ]
    })

    await h.run()

    expect(h.of('history_compacted').length).toBeGreaterThan(0)
    for (const compacted of h.of('history_compacted')) {
      expect(compacted.messages.some((m) => m.content === 'BASE PROMPT')).toBe(false)
    }
  })
})

describe('a turn that ends early', () => {
  it('says why, and leaves the plan and a note for the next turn', async () => {
    const h = harness({
      maxSteps: 2,
      tools: [READ],
      onLimit: async () => false,
      steps: [plan(['read a', 'in-progress'], ['read b', 'pending']), call('srv__read', { path: 'a' }), call('srv__read', { path: 'b' })]
    })

    await h.run()

    expect(h.done()).toMatchObject({ reason: 'step_limit', stats: { steps: 2, toolCalls: 2 } })
    expect(h.of('error')).toEqual([])
    expect(h.of('plan_updated').at(-1)).toMatchObject({
      status: 'paused',
      steps: [{ title: 'read a', status: 'in-progress' }, { title: 'read b', status: 'pending' }]
    })
    const saved = h.synced()
    expect(saved.some((m) => m.role === 'system')).toBe(false)
    expect(saved.at(-1)).toMatchObject({ role: 'user' })
    expect(saved.at(-1)!.content).toMatch(/ended early \(the step limit was reached\)/)
  })

  it('has a scheduled run report its progress instead of failing at the step limit', async () => {
    const h = harness({
      maxSteps: 2,
      tools: [READ],
      steps: [
        plan(['read three', 'in-progress']),
        call('srv__read', { path: 'a' }),
        call('srv__read', { path: 'b' }),
        say('Read a and b; c is left.')
      ]
    })

    await h.run()

    expect(h.requests.at(-1)!.tools).toEqual([])
    expect(h.requests.at(-1)!.messages.at(-1)!.content).toMatch(/step budget for this run is used up/)
    expect(h.of('assistant_text')[0].text).toBe('Read a and b; c is left.')
    expect(h.of('error')).toEqual([])
    expect(h.done()).toMatchObject({ reason: 'step_limit' })
  })

  it('lets the user grant more steps and carry on to the end', async () => {
    const asked: number[] = []
    const h = harness({
      maxSteps: 2,
      tools: [READ],
      onLimit: async (steps) => (asked.push(steps), true),
      steps: [
        plan(['read', 'in-progress']),
        call('srv__read', { path: 'a' }),
        call('srv__read', { path: 'b' }),
        call('srv__read', { path: 'c' }),
        plan(['read', 'completed']),
        say('all read')
      ]
    })

    await h.run()

    expect(asked).toEqual([2])
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('still reports history and a reason when stopped before the first reply', async () => {
    const stop = new AbortController()
    stop.abort()
    const h = harness({ signal: stop.signal, steps: [] })

    await h.run()

    expect(h.chat).not.toHaveBeenCalled()
    expect(h.done()).toMatchObject({ reason: 'aborted' })
    expect(h.synced()).toEqual([{ role: 'user', content: 'go' }])
  })

  it('stops with a reason, not silently, when the request cannot fit', async () => {
    const h = harness({ steps: [] })
    h.lemonade.checkBudget.mockResolvedValue({
      estimatedTokens: 50_000,
      contextSize: 8_192,
      reserve: 512,
      budget: 7_680,
      overflow: true,
      warn: false,
      source: 'server'
    })

    await h.run()

    expect(h.of('error')[0].message).toMatch(/needs about 50000 tokens/)
    expect(h.done()).toMatchObject({ reason: 'overflow' })
  })
})

describe('a plan carried over from an earlier turn', () => {
  // As an older version saved it: pinned in the history, with no plan field.
  const unfinished: ChatMessage[] = [
    { role: 'user', content: 'process the five files' },
    { role: 'assistant', content: 'Working on it.' },
    { role: 'system', content: renderPlanPin([{ title: 'file 1', status: 'completed' }, { title: 'file 2', status: 'pending' }]) },
    { role: 'user', content: 'Continue where you left off.' }
  ]

  it('is read from the old pin as paused, without nagging, and the pin is not saved again', async () => {
    const h = harness({ history: [...unfinished], steps: [say('Nothing more to do.')] })

    await h.run()

    expect(JSON.stringify(h.requests[0].messages)).toContain('[ ] file 2')
    expect(h.notes()).toEqual([expect.stringMatching(/This plan is paused/)])
    expect(h.done()).toMatchObject({ reason: 'final' })
    expect(h.of('plan_updated')).toEqual([])
    expect(h.synced().some((m) => m.role === 'system')).toBe(false)
    expect(JSON.stringify(h.synced())).not.toContain('This plan is paused')
  })
})
