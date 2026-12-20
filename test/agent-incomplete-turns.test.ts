import { describe, expect, it } from 'vitest'
import { RepetitionError, StallError } from '../src/main/lemonade/errors'
import { WRITE, call, harness, plan, say, tool } from './helpers/scripted-agent'

// A reply cut off by the output limit in the middle of a tool call, as llama.cpp
// reports it (seen in real sessions: the reply cap of 2048 tokens ended large
// file-writing calls at about 5.8k characters).
const TRUNCATED_CALL = Object.assign(
  new Error(
    "500 Failed to parse tool call arguments as JSON: [json.exception.parse_error.101] parse error at line 1, column 5898: syntax error while parsing object - unexpected end of input; expected '}'"
  ),
  { status: 500 }
)

describe('a reply cut off by the reply cap', () => {
  it('asks again with a larger cap, without a note and without using up an attempt', async () => {
    const h = harness({ replyCap: 2048, steps: [TRUNCATED_CALL, say('done')] })

    await h.run()

    expect(h.requests.map((r) => r.options?.maxTokens)).toEqual([2048, 4096])
    expect(h.of('agent_notice')[0].text).toMatch(/raised to 4\D?096 tokens/)
    expect(h.of('agent_retry')).toEqual([])
    expect(h.notes()).toEqual([])
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('keeps the raised cap for the rest of the turn', async () => {
    const h = harness({
      replyCap: 1000,
      tools: [WRITE],
      steps: [TRUNCATED_CALL, call('srv__write', { path: 'a' }), say('written')]
    })

    await h.run()

    expect(h.requests.map((r) => r.options?.maxTokens)).toEqual([1000, 2000, 2000])
  })

  it('gives each model call its own allowance of raises, while the raised cap stays', async () => {
    // Cap 2048 in a big window: the first call needs two raises, the next call two more.
    const h = harness({
      replyCap: 2048,
      contextSize: 131_072,
      tools: [WRITE],
      steps: [
        TRUNCATED_CALL,
        TRUNCATED_CALL,
        call('srv__write', { path: 'a' }),
        TRUNCATED_CALL,
        TRUNCATED_CALL,
        say('written')
      ]
    })

    await h.run()

    expect(h.requests.map((r) => r.options?.maxTokens)).toEqual([2048, 4096, 8192, 8192, 16384, 32768])
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('never raises the cap past half the window, and then asks for smaller calls', async () => {
    // 4096-token window: the ceiling is 2048, which the cap already is.
    const h = harness({
      replyCap: 2048,
      contextSize: 4096,
      steps: [TRUNCATED_CALL, TRUNCATED_CALL, TRUNCATED_CALL]
    })

    await h.run()

    expect(h.of('agent_notice')).toEqual([])
    expect(h.notes()).toHaveLength(2)
    expect(h.notes()[0]).toMatch(/output limit in the middle of a tool call/)
    expect(h.of('error')[0].message).toMatch(/failed 3 times/)
    expect(h.done()).toMatchObject({ reason: 'error' })
  })

  it('treats an ordinary malformed-JSON rejection as a parse failure, not a cut-off', async () => {
    const malformed = new Error(
      '500 Failed to parse tool call arguments as JSON: [json.exception.parse_error.101] parse error at line 1, column 9: invalid string: forbidden character after backslash'
    )
    const h = harness({ replyCap: 2048, steps: [malformed, say('ok')] })

    await h.run()

    expect(h.requests.map((r) => r.options?.maxTokens)).toEqual([2048, 2048])
    expect(h.notes()[0]).toMatch(/not valid JSON/)
  })

  it('retries a text reply that hit the limit with more room, and drops the partial one', async () => {
    const h = harness({
      replyCap: 2048,
      steps: [{ content: 'The first half of a long', finish: 'length' }, say('The whole answer.')]
    })

    await h.run()

    expect(h.requests.map((r) => r.options?.maxTokens)).toEqual([2048, 4096])
    expect(h.of('assistant_text').map((e) => e.text)).toEqual(['The whole answer.'])
    expect(JSON.stringify(h.history)).not.toContain('The first half')
  })

  it('keeps a cut-off answer and says so when there is no cap to raise', async () => {
    const h = harness({ replyCap: 0, steps: [{ content: 'A long answer that ends mid', finish: 'length' }] })

    await h.run()

    expect(h.of('assistant_text')[0].text).toContain('A long answer that ends mid')
    expect(h.of('assistant_text')[0].text).toMatch(/cut off at the output limit/)
    expect(h.done()).toMatchObject({ reason: 'length' })
  })

  it('does not run a tool call the server returned cut off, and asks again with more room', async () => {
    const cutOff = { calls: [{ name: 'srv__write', args: '{"path": "a", "content": "half' }], finish: 'length' as const }
    const h = harness({
      replyCap: 2048,
      tools: [WRITE],
      steps: [cutOff, call('srv__write', { path: 'a', content: 'whole' }), say('done')]
    })

    await h.run()

    expect(h.callTool).toHaveBeenCalledTimes(1)
    expect(h.callTool.mock.calls[0][1]).toEqual({ path: 'a', content: 'whole' })
    expect(h.requests.map((r) => r.options?.maxTokens)).toEqual([2048, 4096, 4096])
    // The cut-off call never entered the conversation, so nothing is left unanswered.
    expect(h.synced().filter((m) => m.role === 'tool')).toHaveLength(1)
  })

  it('gives up on a call that keeps being cut off once the cap cannot go higher', async () => {
    const cutOff = { calls: [{ name: 'srv__write', args: '{"path": "a' }], finish: 'length' as const }
    const h = harness({ replyCap: 0, tools: [WRITE], steps: [cutOff, cutOff, cutOff] })

    await h.run()

    expect(h.callTool).not.toHaveBeenCalled()
    expect(h.of('error')[0].message).toMatch(/output limit in the middle of a tool call/)
    expect(h.done()).toMatchObject({ reason: 'length' })
  })
})

describe('a reply cut off in a batch of tool calls', () => {
  const written = { name: 'srv__write', args: { path: 'a', content: '1' } }

  it('runs none of the batch when its last call has no arguments yet, and asks again with more room', async () => {
    const h = harness({
      replyCap: 2048,
      tools: [WRITE],
      steps: [
        plan(['write both files', 'in-progress']),
        // The first call is whole; the second was cut off right after its name.
        { calls: [written, { name: 'srv__write', args: '' }], finish: 'length' },
        { calls: [written, { name: 'srv__write', args: { path: 'b', content: '2' } }] },
        plan(['write both files', 'completed']),
        say('Both files are written.')
      ]
    })

    await h.run()

    // Only the complete retry ran: nothing from the cut-off reply did.
    expect(h.callTool).toHaveBeenCalledTimes(2)
    expect(h.requests.map((r) => r.options?.maxTokens)).toEqual([2048, 2048, 4096, 4096, 4096])
    expect(h.of('agent_notice')[0].text).toMatch(/raised to 4\D?096 tokens/)
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('still runs a reply that reached the limit right after a complete call', async () => {
    const h = harness({
      replyCap: 2048,
      tools: [WRITE],
      steps: [{ calls: [written], finish: 'length' }, say('Written.')]
    })

    await h.run()

    expect(h.callTool).toHaveBeenCalledTimes(1)
    expect(h.requests.map((r) => r.options?.maxTokens)).toEqual([2048, 2048])
  })

  it('accepts empty arguments for a tool that takes none', async () => {
    const h = harness({
      replyCap: 2048,
      tools: [tool('srv__ping')],
      steps: [{ calls: [{ name: 'srv__ping', args: '' }], finish: 'length' }, say('pong')]
    })

    await h.run()

    expect(h.callTool).toHaveBeenCalledTimes(1)
  })
})

describe('a reply that ends as a request for a tool call but holds none', () => {
  it('is asked again when it came with text, instead of ending the turn on that text', async () => {
    const h = harness({
      tools: [WRITE],
      steps: [
        { content: 'Let me write that file now.', finish: 'tool_calls' },
        call('srv__write', { path: 'a', content: '1' }),
        say('The file is written.')
      ]
    })

    await h.run()

    expect(h.notes()[0]).toMatch(/ended as a request for a tool call, but it contained no tool call/)
    expect(h.callTool).toHaveBeenCalledTimes(1)
    expect(h.of('assistant_text').map((e) => e.text)).toEqual(['Let me write that file now.', 'The file is written.'])
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('asks only once per turn, and then takes the text as the answer', async () => {
    const h = harness({
      steps: [{ content: 'First.', finish: 'tool_calls' }, { content: 'Second.', finish: 'tool_calls' }]
    })

    await h.run()

    expect(h.requests).toHaveLength(2)
    expect(h.of('assistant_text').at(-1)!.text).toBe('Second.')
    expect(h.done()).toMatchObject({ reason: 'final' })
  })
})

describe('an empty reply', () => {
  it('is never an answer: it is asked again, and nothing empty is kept or shown', async () => {
    const h = harness({ steps: [{ content: '' }, { content: '  ' }, say('Here is the answer.')] })

    await h.run()

    expect(h.of('assistant_text').map((e) => e.text)).toEqual(['Here is the answer.'])
    expect(h.history.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual([
      'Here is the answer.'
    ])
    expect(h.notes()).toHaveLength(2)
    expect(h.notes()[0]).toMatch(/last reply was empty/)
    expect(h.of('agent_retry').map((e) => [e.attempt, e.max])).toEqual([
      [2, 3],
      [3, 3]
    ])
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('turns thinking off for the second retry, which spent the reply on reasoning', async () => {
    const h = harness({
      steps: [
        { content: '', reasoning: 'let me think' },
        { content: '', reasoning: 'still thinking' },
        say('ok')
      ]
    })

    await h.run()

    expect(h.requests.map((r) => r.options?.enableThinking)).toEqual([undefined, undefined, false])
    expect(h.notes()[0]).toMatch(/only reasoning/)
  })

  it('asks for a report with tools off after repeated empty replies', async () => {
    const h = harness({
      tools: [WRITE],
      steps: [{ content: '' }, { content: '' }, { content: '' }, say('I could not produce more than this.')]
    })

    await h.run()

    const last = h.requests.at(-1)!
    expect(last.tools).toEqual([])
    expect(last.options?.enableThinking).toBe(false)
    expect(h.of('assistant_text')[0].text).toBe('I could not produce more than this.')
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('says so, naming how the reply ended, when even the report is empty', async () => {
    const h = harness({ steps: [{ content: '' }, { content: '' }, { content: '' }, { content: '' }] })

    await h.run()

    expect(h.of('error')[0].message).toMatch(/empty reply \(finish reason: stop\)/)
    expect(h.of('assistant_text')).toEqual([])
    expect(h.done()).toMatchObject({ reason: 'empty_reply' })
  })

  it('asks again, naming the tool call that never came, when a reply ends as a request for one', async () => {
    const h = harness({ steps: [{ content: '', finish: 'tool_calls' }, say('Here is the answer.')] })

    await h.run()

    expect(h.notes()[0]).toMatch(/ended as a request for a tool call, but it contained no tool call/)
    expect(h.of('agent_retry')[0].reason).toMatch(/asked for a tool call but sent none/)
    expect(h.of('assistant_text')).toEqual([{ type: 'assistant_text', text: 'Here is the answer.' }])
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('counts empty replies in a row, not over the whole turn', async () => {
    const h = harness({
      tools: [WRITE],
      steps: [
        plan(['write the files', 'in-progress']),
        call('srv__write', { path: 'a', content: '1' }),
        say(''),
        call('srv__write', { path: 'b', content: '2' }),
        say(''),
        call('srv__write', { path: 'c', content: '3' }),
        say(''),
        plan(['write the files', 'completed']),
        say('All three files are written.')
      ]
    })

    await h.run()

    // Each gap is asked again once, and none of them wraps the turn up with tools off.
    expect(h.requests.every((r) => r.tools.length > 0)).toBe(true)
    expect(h.callTool).toHaveBeenCalledTimes(3)
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('shares one note with the unfinished-plan reminder', async () => {
    const h = harness({
      steps: [
        plan(['write the file', 'pending']),
        { content: '' },
        plan(['write the file', 'completed']),
        say('done')
      ]
    })

    await h.run()

    expect(h.notes()).toHaveLength(1)
    expect(h.notes()[0]).toMatch(/last reply was empty/)
    expect(h.notes()[0]).toMatch(/unfinished steps: write the file/)
  })
})

describe('a reply that looped or stalled', () => {
  it('is retried once with a note, and without thinking when the thinking looped', async () => {
    const h = harness({ steps: [new RepetitionError('reasoning'), say('moving on')] })

    await h.run()

    expect(h.requests.map((r) => r.options?.enableThinking)).toEqual([undefined, false])
    expect(h.notes()[0]).toMatch(/started repeating itself/)
    expect(h.of('agent_retry')[0].reason).toMatch(/repeating itself/)
    expect(h.done()).toMatchObject({ reason: 'final' })
  })

  it('ends the turn on the second loop, with a reason and no empty message', async () => {
    const h = harness({ steps: [new RepetitionError('content'), new RepetitionError('content')] })

    await h.run()

    expect(h.chat).toHaveBeenCalledTimes(2)
    expect(h.of('error')).toEqual([])
    expect(h.of('assistant_text')).toEqual([])
    expect(h.done()).toMatchObject({ reason: 'repetition' })
  })

  it('retries a request that went silent like any other transient failure', async () => {
    const h = harness({ steps: [new StallError('idle', 180), say('back again')] })

    await h.run()

    expect(h.of('agent_retry')[0].reason).toBe('The model stopped responding.')
    expect(h.done()).toMatchObject({ reason: 'final' })
  })
})
