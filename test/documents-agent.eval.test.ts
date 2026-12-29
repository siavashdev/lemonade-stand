// Opt-in: a real local model does everyday Word and Excel jobs through the agent loop
// and the Documents tools; each result is checked in the saved file.
//   LEMONADE_EVAL=1 LEMONADE_EVAL_BASE_URL=http://localhost:13305/api/v1 \
//   LEMONADE_EVAL_MODEL=<model> npm run test:eval:documents
// Optional: LEMONADE_EVAL_TASKS=3,17 runs only those; LEMONADE_EVAL_CONTEXT=<tokens>.
import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatCompletionTool } from 'openai/resources/chat/completions'
import { Agent } from '../src/main/agent/loop'
import { buildEnvironmentBlock, DEFAULT_SYSTEM_PROMPT } from '../src/main/agent/prompt'
import { createWorkbook } from '../src/main/documents/excel/create'
import { loadWorkbook } from '../src/main/documents/excel/edit'
import type { WorkbookData } from '../src/main/documents/excel/model'
import { META_KEY, PRELOAD_TOOLS, type ChatContext, type OfficeKind } from '../src/main/documents/protocol'
import { Documents, TOOLS } from '../src/main/documents/server'
import { LemonadeClient } from '../src/main/lemonade/client'
import type { AgentEvent, ChatMessage } from '../src/shared/types'
import { assertLoopbackEndpoint } from './helpers/eval'
import { docx, p, r, table, tempDir, testEngine, textOf, xmlOf } from './helpers/office'

const enabled = process.env.LEMONADE_EVAL === '1'
const baseUrl = process.env.LEMONADE_EVAL_BASE_URL ?? ''
const model = process.env.LEMONADE_EVAL_MODEL ?? ''
const only = process.env.LEMONADE_EVAL_TASKS?.split(',').map(Number)

interface Result {
  answer: string
  /** The saved Word file, with tracked changes applied and undone. */
  word(): Promise<{ accept: string; reject: string; xml: string }>
  book(): Promise<WorkbookData>
}

interface Task {
  prompt: string
  setup?: (root: string) => Promise<void>
  /** Files attached from outside the Documents folder. */
  attach?: (dir: string) => Promise<string[]>
  check: (result: Result) => Promise<boolean> | boolean
}

const work = enabled ? tempDir() : undefined
const engine = () => testEngine(work!.path)
const h1 = '<w:pStyle w:val="Heading1"/>'

async function contract(root: string): Promise<void> {
  writeFileSync(
    join(root, 'contract.docx'),
    await docx(
      p(r('Service Agreement'), h1) +
        p(r('This agreement is between Northwind Traders and Contoso.')) +
        p(r('Payment is due on 1 March 2026.')) +
        p(r('Northwind Traders will deliver weekly reports.')) +
        p(r('Termination'), h1) +
        p(r('Either party may end this agreement with 30 days notice.')) +
        p(r('This paragraph is obsolete.')) +
        table([['Item', 'Price'], ['Lemons', '10'], ['Sugar', '4']])
    )
  )
}

async function sales(root: string): Promise<void> {
  await createWorkbook(join(root, 'sales.xlsx'), engine(), [
    {
      name: 'Sales',
      columns: [{ header: 'Region' }, { header: 'Units', type: 'number' }, { header: 'Price', type: 'currency' }, { header: 'Revenue', type: 'currency', formula: '=B2*C2' }],
      rows: [['North', 120, 2], ['South', 80, 2.5], ['East', 150, 1.5]],
      totals: ['Units', 'Revenue']
    }
  ])
}

const cell = (book: WorkbookData, ref: string, sheet = 0) => book.sheets[sheet]?.cells.get(ref)
const numbers = (book: WorkbookData): number[] =>
  book.sheets.flatMap((s) => [...s.cells.values()].flatMap((c) => (typeof c.value === 'number' ? [c.value] : [])))
const texts = (book: WorkbookData): string[] =>
  book.sheets.flatMap((s) => [...s.cells.values()].flatMap((c) => (typeof c.value === 'string' ? [c.value] : [])))
const has = (text: string, ...parts: string[]) => parts.every((part) => text.toLowerCase().includes(part.toLowerCase()))

const TASKS: Task[] = [
  { prompt: 'Create a Word report, report.docx, with a title and the headings Summary, Findings and Next steps.',
    check: async (res) => { const w = await res.word(); return has(w.accept, 'Summary', 'Findings', 'Next steps') && /Heading/.test(w.xml) } },
  { prompt: 'Make a Word document, fruit.docx, with a table of fruit prices: Lemon 0.50, Lime 0.40, Orange 0.70.',
    check: async (res) => { const w = await res.word(); return /<w:tbl>/.test(w.xml) && has(w.accept, 'Lemon', 'Lime', 'Orange', '0.70') } },
  { prompt: 'Write meeting minutes in minutes.docx with a bulleted list of action items: book the room, send the agenda, order lemons.',
    check: async (res) => { const w = await res.word(); return /<w:numPr>/.test(w.xml) && has(w.accept, 'book the room', 'send the agenda', 'order lemons') } },
  { setup: async (root) => writeFileSync(join(root, 'notes.md'), '# Launch plan\n\nWe launch on Friday.\n\n- Press release\n- Demo\n'),
    prompt: 'Turn notes.md into a Word document called plan.docx.',
    check: async (res) => has((await res.word()).accept, 'Launch plan', 'Friday', 'Press release') },
  { prompt: 'Draft a short Word letter, letter.docx, to Sam thanking them for the 25 kg of lemons.',
    check: async (res) => has((await res.word()).accept, 'Sam', '25 kg') },
  { setup: contract, prompt: 'In contract.docx the payment date should be 15 April 2026 instead of 1 March 2026.',
    check: async (res) => { const w = await res.word(); return has(w.accept, '15 April 2026') && has(w.reject, '1 March 2026') && /<w:ins /.test(w.xml) } },
  { setup: contract, prompt: 'In contract.docx, rename Northwind Traders to Fabrikam everywhere.',
    check: async (res) => { const w = await res.word(); return has(w.accept, 'Fabrikam') && !has(w.accept, 'Northwind') } },
  { setup: contract, prompt: 'Add to contract.docx, under the Termination heading, a paragraph saying: Notice must be given in writing.',
    check: async (res) => { const t = (await res.word()).accept; return t.indexOf('Notice must be given in writing') > t.indexOf('Termination') } },
  { setup: contract, prompt: 'Delete the obsolete paragraph from contract.docx.',
    check: async (res) => !has((await res.word()).accept, 'obsolete') },
  { setup: contract, prompt: 'Add a comment to the payment sentence in contract.docx asking: Is this date confirmed?',
    check: async (res) => /<w:commentRangeStart /.test((await res.word()).xml) },
  { setup: contract, prompt: 'In contract.docx, make the line "Either party may end this agreement with 30 days notice." a Heading 2.',
    check: async (res) => /<w:pStyle w:val="Heading2"\/>/.test((await res.word()).xml) },
  { setup: contract, prompt: 'Add Honey at 6 to the price table in contract.docx.',
    check: async (res) => has((await res.word()).accept, 'Honey', '6') },
  { setup: contract, prompt: 'In contract.docx, the price of Sugar is now 5.',
    check: async (res) => /Sugar[^A-Za-z]*5/.test((await res.word()).accept) },
  { setup: contract, prompt: 'Update contract.docx in place, without tracked changes: notice is 60 days, not 30.',
    check: async (res) => { const w = await res.word(); return has(w.accept, '60 days') && !/<w:ins /.test(w.xml) } },
  { setup: contract, prompt: 'When is payment due according to contract.docx?',
    check: (res) => has(res.answer, 'March') },
  { prompt: 'Create budget.xlsx with expenses Rent 1200, Power 150, Lemons 300 and a total.',
    check: async (res) => numbers(await res.book()).includes(1650) && [...(await res.book()).sheets[0].cells.values()].some((c) => /SUM/i.test(c.formula ?? '')) },
  { prompt: 'Make an order spreadsheet, order.xlsx, with columns Item, Quantity, Unit price and Line total (a formula), for 3 crates at 12.50 and 5 bags at 4.',
    check: async (res) => { const n = numbers(await res.book()); return n.includes(37.5) && n.includes(20) } },
  { setup: async (root) => writeFileSync(join(root, 'visits.csv'), 'Day,Visitors\nMon,30\nTue,45\nWed,50\n'),
    prompt: 'Turn visits.csv into an Excel file, visits.xlsx, with a total of visitors.',
    check: async (res) => numbers(await res.book()).includes(125) },
  { prompt: 'Create chart.xlsx with monthly sales Jan 100, Feb 140, Mar 180 and a column chart of them.',
    check: async (res) => (await res.book()).sheets.some((s) => s.charts > 0) },
  { prompt: 'Create margins.xlsx listing products Juice with margin 40% and Ice with margin 65%.',
    check: async (res) => { const n = numbers(await res.book()); return n.includes(0.4) && n.includes(0.65) } },
  { setup: sales, prompt: 'Add West with 60 units at 3 to sales.xlsx.',
    check: async (res) => { const b = await res.book(); return texts(b).includes('West') && numbers(b).includes(410) && numbers(b).includes(845) } },
  { setup: sales, prompt: 'In sales.xlsx, North actually sold 130 units.',
    check: async (res) => { const b = await res.book(); return cell(b, 'B2')?.value === 130 && cell(b, 'D2')?.value === 260 } },
  { setup: sales, prompt: 'Add a column to sales.xlsx called Commission that is 10% of each region\'s revenue.',
    check: async (res) => { const n = numbers(await res.book()); return n.includes(24) && n.includes(20) && n.includes(22.5) } },
  { setup: sales, prompt: 'Format the Units column in sales.xlsx with a thousands separator.',
    check: async (res) => { const b = await res.book(); return /#,##0/.test(b.format(cell(b, 'B2')!.style)) } },
  { setup: sales, prompt: 'Add a sheet called Summary to sales.xlsx that shows the total revenue with a formula.',
    check: async (res) => { const b = await res.book(); return b.sheets.length === 2 && [...b.sheets[1].cells.values()].some((c) => Number(c.value) === 665) } },
  { setup: sales, prompt: 'What is the total number of units in sales.xlsx?',
    check: (res) => has(res.answer, '350') },
  { setup: sales, prompt: 'Which region in sales.xlsx had the highest revenue?',
    check: (res) => has(res.answer, 'North') },
  { setup: sales, prompt: 'Change East\'s price in sales.xlsx to 2 and tell me the new total revenue.',
    check: async (res) => numbers(await res.book()).includes(740) && has(res.answer, '740') },
  { setup: sales, prompt: 'In sales.xlsx set South to 100 units and add a region Central with 10 units at 2.',
    check: async (res) => { const b = await res.book(); return texts(b).includes('Central') && numbers(b).includes(100) && numbers(b).includes(10) } },
  { attach: async (dir) => { const file = join(dir, 'invoice.docx'); writeFileSync(file, await docx(p(r('Invoice total: 90 dollars.')))); return [file] },
    prompt: 'The attached invoice total should read 95 dollars.',
    check: async (res) => has((await res.word()).accept, '95 dollars') }
]

const results: string[] = []

describe.skipIf(!enabled)('documents with a real local model', () => {
  afterAll(() => {
    if (results.length) console.log(`\n${results.join('\n')}\n${results.filter((l) => l.includes(' pass ')).length}/${results.length} passed with ${model}`)
    work?.remove()
  })

  const selected = TASKS.map((task, index) => ({ ...task, n: index + 1 })).filter((t) => !only || only.includes(t.n))

  it.each(selected)('task $n: $prompt', async (task) => {
    assertLoopbackEndpoint(baseUrl, model)
    const root = join(work!.path, `task-${task.n}`)
    const outside = join(work!.path, `outside-${task.n}`)
    mkdirSync(root, { recursive: true })
    mkdirSync(outside, { recursive: true })
    await task.setup?.(root)
    const attachments = (await task.attach?.(outside)) ?? []
    const documents = new Documents(root, engine(), work!.path)
    const context: ChatContext = { sessionId: `task-${task.n}`, chatName: 'Eval', attachments }
    const tools: ChatCompletionTool[] = TOOLS.map((t) => ({ type: 'function', function: { name: `documents__${t.name}`, description: t.description, parameters: t.inputSchema } }))
    const failures: string[] = []
    const mcp = {
      getOpenAiTools: () => tools,
      getTools: () => TOOLS.map((t) => ({ qualifiedName: `documents__${t.name}`, serverId: 'documents', toolName: t.name, description: t.description! })),
      getToolSchema: (name: string) => TOOLS.find((t) => `documents__${t.name}` === name)?.inputSchema,
      isReadOnlyTool: (name: string) => TOOLS.find((t) => `documents__${t.name}` === name)?.annotations?.readOnlyHint === true,
      documentTools: (kinds: OfficeKind[]) => {
        const wanted = new Set(kinds.flatMap((k) => PRELOAD_TOOLS[k].map((t) => `documents__${t}`)))
        return tools.filter((t) => t.type === 'function' && wanted.has(t.function.name))
      },
      fileMutationWarning: () => undefined,
      discardFilePreview: () => {},
      callTool: async (name: string, args: Record<string, unknown>) => {
        const result = await documents.call(name.replace(/^documents__/, ''), args, { [META_KEY]: context })
        const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
        if (result.isError) failures.push(`${name}: ${text}`)
        return { text: result.isError ? `Tool error: ${text}` : text, images: [] }
      }
    }
    const contextSize = Number(process.env.LEMONADE_EVAL_CONTEXT) || undefined
    const agent = new Agent(new LemonadeClient(baseUrl, '', model, contextSize, 512, 8192), mcp as never, 20, DEFAULT_SYSTEM_PROMPT, 0.85, {
      environment: () => buildEnvironmentBlock({ platform: process.platform, now: new Date(), roots: [], documentsFolder: root, servers: ['documents'] })
    })
    const attached = attachments.length ? `\n\nAttached files only the documents tools can open:\n- ${attachments.join('\n- ')}` : ''
    const history: ChatMessage[] = [{ role: 'user', content: task.prompt + attached }]
    const events: AgentEvent[] = []
    const started = Date.now()
    await agent.run(history, (e) => events.push(e), async () => true, undefined, async () => false, undefined, undefined, undefined, undefined, {
      toolContext: () => context
    })

    const output = join(root, 'Eval', 'output')
    const saved = (extension: string): string => {
      const file = existsSync(output) ? readdirSync(output).find((f) => f.endsWith(extension)) : undefined
      if (!file) throw new Error(`no ${extension} was saved`)
      return join(output, file)
    }
    const answer = events.flatMap((e) => (e.type === 'assistant_text' ? [e.text] : [])).join('\n')
    let passed = false
    let why = ''
    try {
      passed = await task.check({
        answer,
        word: async () => {
          const data = readFileSync(saved('.docx'))
          return { accept: (await textOf(data, 'accept')).join('\n'), reject: (await textOf(data, 'reject')).join('\n'), xml: await xmlOf(data) }
        },
        book: async () => loadWorkbook(saved('.xlsx'))
      })
    } catch (error) {
      why = error instanceof Error ? error.message : String(error)
    }
    const calls = events.flatMap((e) => (e.type === 'tool_call' ? [`${e.tool} ${JSON.stringify(e.args)}`] : []))
    results.push(
      `task ${String(task.n).padStart(2)} ${passed ? 'pass' : 'FAIL'} ${((Date.now() - started) / 1000).toFixed(0).padStart(3)}s ${calls.length} calls ` +
        `${failures.length} failed ${passed ? '' : `| ${why} "${answer.slice(0, 160)}"\n    ${calls.join('\n    ').slice(0, 1500)}`}` +
        failures.map((f) => `\n    ! ${f.slice(0, 300)}`).join('')
    )
    expect(events.some((e) => e.type === 'done')).toBe(true)
  }, 600_000)
})
