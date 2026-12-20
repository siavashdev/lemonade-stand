import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Agent } from '../src/main/agent/loop'
import {
  deleteRecipe,
  getRecipes,
  importRecipeFiles,
  listRecipes,
  saveRecipe,
  setRecipeEnabled
} from '../src/main/recipes/store'
import {
  buildRecipeAppendix,
  findSlashToken,
  matchRecipes,
  parseRecipeAppendix,
  parseRecipeBlocks,
  removeSlashToken,
  parseRecipeMarkdown,
  serializeRecipeMarkdown,
  slugifyRecipeName,
  uniqueRecipeId
} from '../src/shared/recipes'
import type { ChatMessage, Recipe } from '../src/shared/types'

describe('parseRecipeMarkdown / serializeRecipeMarkdown', () => {
  it('reads name and description from frontmatter', () => {
    const parsed = parseRecipeMarkdown(
      '---\nname: Triage bugs\ndescription: Use when a bug is reported\n---\n\n1. Reproduce it\n'
    )
    expect(parsed).toEqual({
      name: 'Triage bugs',
      description: 'Use when a bug is reported',
      body: '1. Reproduce it'
    })
  })

  it('supports quoted values and folded descriptions', () => {
    const parsed = parseRecipeMarkdown(
      '---\nname: "A: B"\ndescription: >\n  first line\n  second line\n---\nBody'
    )
    expect(parsed.name).toBe('A: B')
    expect(parsed.description).toBe('first line second line')
  })

  it('falls back to the heading and first paragraph without frontmatter', () => {
    const parsed = parseRecipeMarkdown('# Deploy checklist\n\nRun the smoke tests first.\n\n- step', 'x')
    expect(parsed.name).toBe('Deploy checklist')
    expect(parsed.description).toBe('Run the smoke tests first.')
  })

  it('uses the fallback name for a bare paragraph and tolerates CRLF', () => {
    const parsed = parseRecipeMarkdown('---\r\nname: Win\r\n---\r\nText here', 'fallback')
    expect(parsed.name).toBe('Win')
    expect(parseRecipeMarkdown('Just text', 'fallback').name).toBe('fallback')
  })

  it('round-trips awkward characters', () => {
    const recipe = { name: 'Say "hi": now', description: 'line1\nline2', body: '# Steps\n- one' }
    expect(parseRecipeMarkdown(serializeRecipeMarkdown(recipe))).toEqual(recipe)
  })
})

describe('recipe ids', () => {
  it('slugifies names and never returns an empty id', () => {
    expect(slugifyRecipeName('  Triage: Bugs & Issues! ')).toBe('triage-bugs-issues')
    expect(slugifyRecipeName('Café Déjà')).toBe('cafe-deja')
    expect(slugifyRecipeName('!!!')).toBe('recipe')
  })

  it('suffixes an id that is already taken', () => {
    expect(uniqueRecipeId('Foo', ['foo', 'foo-2'])).toBe('foo-3')
    expect(uniqueRecipeId('Foo', [])).toBe('foo')
  })
})

describe('buildRecipeAppendix', () => {
  it('appends full bodies after the request', () => {
    const out = buildRecipeAppendix([{ name: 'One', body: ' steps ' }])
    expect(out.startsWith('\n\n---')).toBe(true)
    expect(out).toContain('### Recipe: One\nsteps')
    expect(buildRecipeAppendix([])).toBe('')
  })
})

describe('parseRecipeAppendix', () => {
  it('reads back what buildRecipeAppendix wrote, with the request text untouched', () => {
    const recipes = [
      { name: 'Extract', body: 'Step one.\n\n### Notes\nKeep this heading.\nStep two.' },
      { name: 'Report', body: 'Write it up.' }
    ]
    const message = `do the job${buildRecipeAppendix(recipes)}`

    expect(parseRecipeAppendix(message)).toEqual({ text: 'do the job', recipes })
  })

  it('leaves a message without an appendix alone', () => {
    expect(parseRecipeAppendix('plain request')).toEqual({ text: 'plain request', recipes: [] })
    expect(parseRecipeBlocks('no blocks here')).toEqual([])
  })

  it('uses the last appendix when the request itself mentions the marker text', () => {
    const pasted = buildRecipeAppendix([{ name: 'Quoted', body: 'not real' }])
    const message = `look at this: ${pasted}${buildRecipeAppendix([{ name: 'Real', body: 'steps' }])}`
    expect(parseRecipeAppendix(message).recipes).toEqual([{ name: 'Real', body: 'steps' }])
  })
})

describe('recipe store', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'recipes-'))
    // The app's config dir always exists; settings are written into it.
    mkdirSync(join(dir, 'config'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const input = { name: 'Triage bugs', description: 'When bugs arrive', body: 'Do it', enabled: true }

  it('saves, lists, updates and deletes a recipe', () => {
    const saved = saveRecipe(dir, input)
    expect(saved.id).toBe('triage-bugs')
    expect(listRecipes(dir)).toEqual([saved])

    saveRecipe(dir, { ...saved, body: 'Updated' })
    expect(listRecipes(dir)).toHaveLength(1)
    expect(listRecipes(dir)[0].body).toBe('Updated')

    deleteRecipe(dir, saved.id)
    expect(listRecipes(dir)).toEqual([])
  })

  it('gives a same-named recipe a distinct id instead of overwriting', () => {
    const a = saveRecipe(dir, input)
    const b = saveRecipe(dir, input)
    expect(b.id).not.toBe(a.id)
    expect(listRecipes(dir)).toHaveLength(2)
  })

  it('persists the enabled flag outside the SKILL.md', () => {
    const saved = saveRecipe(dir, input)
    setRecipeEnabled(dir, saved.id, false)
    expect(listRecipes(dir)[0].enabled).toBe(false)
    setRecipeEnabled(dir, saved.id, true)
    expect(listRecipes(dir)[0].enabled).toBe(true)
  })

  it('rejects empty and oversized recipes', () => {
    expect(() => saveRecipe(dir, { ...input, name: ' ' })).toThrow(/name/)
    expect(() => saveRecipe(dir, { ...input, body: '' })).toThrow(/instructions/)
    expect(() => saveRecipe(dir, { ...input, body: 'x'.repeat(40_000) })).toThrow(/too long/)
  })

  it('imports files, reporting the ones it cannot use', () => {
    const outcome = importRecipeFiles(dir, [
      { name: 'good.md', content: '---\nname: Good\ndescription: d\n---\nSteps' },
      { name: 'empty.md', content: '---\nname: Empty\n---\n' }
    ])
    expect(outcome.imported).toBe(1)
    expect(outcome.errors).toHaveLength(1)
    expect(outcome.errors[0]).toContain('empty.md')
    expect(listRecipes(dir).map((r) => r.name)).toEqual(['Good'])
  })

  it('looks recipes up by id and ignores unknown ids', () => {
    const saved = saveRecipe(dir, input)
    expect(getRecipes(dir, [saved.id, 'nope']).map((r) => r.id)).toEqual([saved.id])
  })

  it('cannot be tricked into leaving the recipes folder', () => {
    deleteRecipe(dir, '../..')
    expect(listRecipes(dir)).toEqual([])
  })
})

describe('slash recipe picker helpers', () => {
  const r = (id: string, enabled = true): Recipe => ({
    id,
    name: `Name ${id}`,
    description: '',
    body: 'b',
    enabled
  })

  it('finds a /query at the start of the text or after whitespace, ending at the caret', () => {
    expect(findSlashToken('/', 1)).toEqual({ start: 0, end: 1, query: '' })
    expect(findSlashToken('fix this /tri', 13)).toEqual({ start: 9, end: 13, query: 'tri' })
    expect(findSlashToken('a\n/x', 4)).toEqual({ start: 2, end: 4, query: 'x' })
  })

  it('ignores slashes that are not a recipe trigger', () => {
    expect(findSlashToken('and/or', 6)).toBeNull()
    expect(findSlashToken('see /home/user', 14)).toBeNull()
    expect(findSlashToken('/tri age', 8)).toBeNull()
    expect(findSlashToken('/tri', 0)).toBeNull()
  })

  it('matches only enabled recipes by name or id', () => {
    const list = [r('triage'), r('deploy'), r('tri-off', false)]
    expect(matchRecipes(list, '').map((x) => x.id)).toEqual(['triage', 'deploy'])
    expect(matchRecipes(list, 'TRI').map((x) => x.id)).toEqual(['triage'])
    expect(matchRecipes(list, 'zzz')).toEqual([])
  })

  it('removes the token and one following space', () => {
    const text = 'fix /tri this'
    const token = findSlashToken(text.slice(0, 8), 8)!
    expect(removeSlashToken(text, token)).toEqual({ text: 'fix this', caret: 4 })
    expect(removeSlashToken('/x', { start: 0, end: 2, query: 'x' })).toEqual({ text: '', caret: 0 })
  })
})

describe('Agent and recipes', () => {
  it('never exposes the recipe library: no use_recipe tool and an unchanged system prompt', async () => {
    const chat = vi.fn().mockResolvedValue({ message: { role: 'assistant', content: 'ok' } })
    const lemonade = {
      chat,
      checkBudget: vi.fn(async () => ({
        estimatedTokens: 1,
        contextSize: 8192,
        reserve: 512,
        budget: 7680,
        overflow: false,
        warn: false,
        source: 'server'
      })),
      contextBreakdown: vi.fn(async () => ({}))
    }
    const mcp = { getOpenAiTools: () => [], callTool: vi.fn() }
    const agent = new Agent(lemonade as never, mcp as never, 5, 'BASE', 0)
    const history: ChatMessage[] = [{ role: 'user', content: 'go' }]

    await agent.run(history, () => {}, async () => true)

    expect(history[0]).toEqual({ role: 'system', content: 'BASE' })
    const names = (chat.mock.calls[0][1] as { function: { name: string } }[]).map((t) => t.function.name)
    expect(names).not.toContain('use_recipe')
  })
})
