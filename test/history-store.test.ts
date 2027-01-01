import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { join, resolve } from 'node:path'
import type { ChatMessage, StoredSession } from '../src/shared/types'
import { clearSessions, deleteSession, listSessions, readSession, writeSession } from '../src/main/history/store'

vi.mock('node:fs', { spy: true })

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

  it('keeps separate runs under the same Pitcher even if display titles differ', () => {
    const pitcherRun = { pitcherId: 'scheduled', startedAt: 42, durationMs: 1200, toolCalls: 3 }
    writeSession(dir, { ...stored(3), id: 'first-run', pourStatus: 'error', pitcherRun })
    writeSession(dir, { ...stored(3), id: 'second-run', title: 'Renamed Pitcher', pourStatus: 'ok',
      pitcherRun: { ...pitcherRun, startedAt: 55, arrivals: ['/inbox/new.txt'] } })
    expect(listSessions(dir)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'first-run', pourStatus: 'error', pitcherRun }),
      expect.objectContaining({ id: 'second-run', pourStatus: 'ok', pitcherRun: expect.objectContaining({
        pitcherId: 'scheduled', arrivals: ['/inbox/new.txt']
      }) })
    ]))
  })

  it('searches visible messages rather than compacted history and sorts pins first', () => {
    writeRaw('older.json', {
      ...stored(3), id: 'older', title: 'Older', pinned: true,
      entries: [{ kind: 'assistant', text: 'The ORCHARD is ready' }]
    })
    writeRaw('newer.json', {
      ...stored(3), id: 'newer', title: 'Orchard plan', updatedAt: 9,
      entries: [{ kind: 'tool', label: 'read', detail: 'hidden term' }]
    })
    expect(listSessions(dir, ' Orchard ').map((chat) => chat.id)).toEqual(['older', 'newer'])
    expect(listSessions(dir, 'hidden term')).toEqual([])
    expect(listSessions(dir)[0]).toMatchObject({ id: 'older', pinned: true })
  })

  it('keeps the count an older file was saved with', () => {
    writeRaw('old.json', { ...stored(7), id: 'old' })

    expect(listSessions(dir)[0].messageCount).toBe(7)
  })

  it('works the count out for a file that was saved without one', () => {
    writeRaw('bare.json', { id: 'bare', title: 'Bare', createdAt: 1, updatedAt: 1, history, entries: [] })

    expect(listSessions(dir)[0].messageCount).toBe(3)
  })

  it('turns the emoji an older Pitcher run put in its title into a status', () => {
    writeRaw('pour.json', { ...stored(2), id: 'pour', title: '⚠️ Morning report' })

    expect(readSession(dir, 'pour')).toMatchObject({ title: 'Morning report', pourStatus: 'error' })
    expect(listSessions(dir)[0]).toMatchObject({ title: 'Morning report', pourStatus: 'error' })
  })

  it('leaves the emoji on a chat whose first message the user started with it', () => {
    const typed: ChatMessage[] = [{ role: 'user', content: '⚠️ Build failed' }]
    writeRaw('typed.json', { ...stored(1), id: 'typed', title: '⚠️ Build failed', history: typed })

    expect(readSession(dir, 'typed')?.title).toBe('⚠️ Build failed')
    expect(readSession(dir, 'typed')).not.toHaveProperty('pourStatus')
  })

  it('keeps the last saved chat if the final replace fails', async () => {
    const path = join(dir, 'conversations', 'chat.json')
    writeSession(dir, stored(3))
    const { renameSync } = await vi.importActual<typeof fs>('node:fs')
    const rename = vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (to === path) throw new Error('simulated write failure')
      renameSync(from, to)
    })
    try {
      expect(() => writeSession(dir, { ...stored(3), title: 'New title' })).toThrow('simulated write failure')
      expect(readSession(dir, 'chat')?.title).toBe('Chat')
      expect(fs.readdirSync(join(dir, 'conversations')).sort()).toEqual(['chat.json', 'chat.json.bak'])
    } finally {
      rename.mockRestore()
    }
  })

  it('opens a valid backup, keeps it when repairing, and lists a chat with no usable copy', () => {
    writeSession(dir, stored(3))
    writeSession(dir, { ...stored(3), title: 'Later' })
    const path = join(dir, 'conversations', 'chat.json')
    writeFileSync(path, '{')
    writeRaw('bad.json', { id: 'bad' })

    expect(listSessions(dir)).toMatchObject([
      { id: 'chat', title: 'Chat', storageStatus: 'recovered' },
      { id: 'bad', storageStatus: 'unreadable' }
    ])
    expect(readSession(dir, 'chat')).toMatchObject({ title: 'Chat', history })
    writeSession(dir, { ...stored(3), title: 'Repaired' })
    expect(readSession(dir, 'chat')?.title).toBe('Repaired')
    rmSync(path)
    expect(readSession(dir, 'chat')?.title).toBe('Chat')
  })

  it('deletes all copies, including backup-only chats, without leaving them in History', () => {
    writeRaw('chat.json.bak', stored(3))
    writeRaw('chat.json.71a644ce-dbd6-4ef2-a541-e9794ed2e16a.tmp', stored(3))
    writeRaw('other.json.bak', { ...stored(3), id: 'other' })
    writeRaw('unrelated.txt', {})

    expect(deleteSession(dir, 'chat').map((s) => s.id)).toEqual(['other'])
    expect(clearSessions(dir)).toEqual([])
    expect(fs.readdirSync(join(dir, 'conversations'))).toEqual(['unrelated.txt'])
  })
})
