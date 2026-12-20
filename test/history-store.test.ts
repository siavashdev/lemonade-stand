import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ChatMessage, StoredSession } from '../src/shared/types'
import { listSessions, writeSession } from '../src/main/history/store'

// Each test gets its own folder under the gitignored temp/ directory.
const SCRATCH = resolve(__dirname, '..', 'temp')

const history: ChatMessage[] = [
  { role: 'user', content: 'task' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'c1' }] },
  { role: 'tool', content: 'file contents', tool_call_id: 'c1' },
  { role: 'system', content: 'Current plan (not finished until every step is checked):\n[ ] step' },
  { role: 'assistant', content: 'done' }
]

describe('saved conversation list', () => {
  let dir: string

  beforeEach(() => {
    mkdirSync(SCRATCH, { recursive: true })
    dir = mkdtempSync(join(SCRATCH, 'history-store-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const writeRaw = (file: string, data: object): void => {
    mkdirSync(join(dir, 'conversations'), { recursive: true })
    writeFileSync(join(dir, 'conversations', file), JSON.stringify(data))
  }

  const stored = (messageCount: number): StoredSession => ({
    id: 'chat',
    title: 'Chat',
    createdAt: 1,
    updatedAt: 1,
    messageCount,
    history,
    entries: []
  })

  it('counts only user and assistant messages when saving', () => {
    const [saved] = writeSession(dir, stored(history.length))

    expect(saved.messageCount).toBe(3)
  })

  it('keeps the count an older file was saved with', () => {
    writeRaw('old.json', { ...stored(7), id: 'old' })

    expect(listSessions(dir)[0].messageCount).toBe(7)
  })

  it('works the count out for a file that was saved without one', () => {
    writeRaw('bare.json', { id: 'bare', title: 'Bare', createdAt: 1, updatedAt: 1, history, entries: [] })

    expect(listSessions(dir)[0].messageCount).toBe(3)
  })
})
