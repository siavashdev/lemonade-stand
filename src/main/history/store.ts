import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SessionSummary, StoredSession } from '@shared/types'
import { matchesChatMessage } from '@shared/sessions'
import { isJsonObject, readSavedJson, writeSavedJson } from '../json-file'

// Saved conversations live one-file-per-session under `conversations/` inside
// the app's writable config dir (the same per-user location servers.json and
// settings.json are seeded into). One file per session keeps a long history from
// forcing a full rewrite on every save, and isolates a single corrupt file so it
// can't take down the whole list.
const DIR = 'conversations'

function historyDir(cwd: string): string {
  return resolve(cwd, DIR)
}

// Session ids are app-generated UUIDs, but sanitize anyway so a malformed id can
// never escape the conversations directory via `..` or path separators.
function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '')
}

function sessionPath(cwd: string, id: string): string {
  return join(historyDir(cwd), `${sanitizeId(id)}.json`)
}

// Older versions marked a Pitcher run by starting its title with an emoji.
const LEGACY_POUR_MARKS = [
  ['🥤 ', 'ok'],
  ['⚠️ ', 'error'],
  ['⏹️ ', 'stopped']
] as const

function upgradePourTitle(session: StoredSession): StoredSession {
  const legacy = LEGACY_POUR_MARKS.find(([mark]) => session.title.startsWith(mark))
  if (!legacy) return session
  // A chat is titled from its first message, which may start with the same emoji.
  const typed = session.history.find((m) => m.role === 'user')?.content
  if (typeof typed === 'string' && typed.trim().startsWith(session.title)) return session
  const [mark, pourStatus] = legacy
  return { ...session, title: session.title.slice(mark.length), pourStatus }
}

function readSavedSession(cwd: string, id: string) {
  const saved = readSavedJson(sessionPath(cwd, id), (value): value is StoredSession =>
    isJsonObject(value) &&
    value.id === sanitizeId(id) &&
    typeof value.title === 'string' &&
    typeof value.createdAt === 'number' &&
    typeof value.updatedAt === 'number' &&
    Array.isArray(value.history) &&
    (value.entries === undefined || Array.isArray(value.entries))
  )
  return saved.status === 'ok' || saved.status === 'recovered'
    ? { ...saved, value: upgradePourTitle(saved.value) }
    : saved
}

function sessionFiles(dir: string): { id: string; name: string }[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const match = /^([a-zA-Z0-9_-]+)\.json(?:\.bak)?(?:\.[0-9a-f-]{36}\.tmp)?$/.exec(name)
    return match ? [{ id: match[1], name }] : []
  })
}

/** User and assistant messages only: a history also holds tool results and pinned
 * system notes. Kept in step with the count the renderer saves. */
function countMessages(history: unknown): number {
  if (!Array.isArray(history)) return 0
  return history.filter((m) => m?.role === 'user' || m?.role === 'assistant').length
}

/** Metadata-only view of a stored session, for the sidebar list. Older files keep
 * the count they were saved with; only a missing one is worked out from the history. */
function toSummary(s: StoredSession): SessionSummary {
  return {
    id: s.id,
    title: s.title,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    messageCount: Number.isFinite(s.messageCount) ? s.messageCount : countMessages(s.history),
    ...(s.pinned ? { pinned: true } : {}),
    ...(s.interrupted ? { interrupted: true } : {}),
    ...(s.pourStatus ? { pourStatus: s.pourStatus } : {}),
    ...(s.pitcherRun ? { pitcherRun: s.pitcherRun } : {})
  }
}

/** List saved conversations, newest first, including copies that need recovery. */
export function listSessions(cwd: string, query = ''): SessionSummary[] {
  const needle = query.trim().toLowerCase()
  const ids = new Set(
    sessionFiles(historyDir(cwd)).filter(({ name }) => !name.endsWith('.tmp')).map(({ id }) => id)
  )
  const summaries: SessionSummary[] = []
  for (const id of ids) {
    const saved = readSavedSession(cwd, id)
    if (needle && saved.status !== 'ok' && saved.status !== 'recovered') continue
    if (needle && (saved.status === 'ok' || saved.status === 'recovered') &&
        !saved.value.title.toLowerCase().includes(needle) &&
        !(saved.value.entries ?? []).some((entry) => matchesChatMessage(entry, needle))) continue
    if (saved.status === 'ok') {
      summaries.push(toSummary(saved.value))
    } else if (saved.status === 'recovered') {
      summaries.push({ ...toSummary(saved.value), storageStatus: 'recovered' })
    } else if (saved.status === 'unreadable') {
      summaries.push({
        id, title: 'Unreadable conversation', createdAt: 0, updatedAt: 0, messageCount: 0,
        storageStatus: 'unreadable'
      })
    }
  }
  return summaries.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt)
}

/** Read one full saved conversation, or null when it doesn't exist / is corrupt. */
export function readSession(cwd: string, id: string): StoredSession | null {
  const saved = readSavedSession(cwd, id)
  if (saved.status === 'unreadable') {
    console.warn(`[history] cannot read ${sessionPath(cwd, id)} (${saved.reason})`)
  }
  return saved.status === 'ok' || saved.status === 'recovered' ? saved.value : null
}

/** Persist a conversation, normalizing its metadata (timestamps, message count)
 * before writing. Returns the refreshed session list. */
export function writeSession(cwd: string, session: StoredSession): SessionSummary[] {
  mkdirSync(historyDir(cwd), { recursive: true })
  const now = Date.now()
  const normalized: StoredSession = {
    ...session,
    createdAt: session.createdAt || now,
    updatedAt: now,
    messageCount: countMessages(session.history)
  }
  writeSavedJson(sessionPath(cwd, session.id), normalized, readSavedSession(cwd, session.id))
  return listSessions(cwd)
}

function removeSessionFiles(cwd: string, id?: string): void {
  const dir = historyDir(cwd)
  const files = sessionFiles(dir).filter((file) => id === undefined || file.id === id)
  // Remove backups before primaries so a failed backup deletion can't make a
  // conversation reappear as recovered. Also remove interrupted-write temp files.
  files.sort((a, b) => Number(a.name.endsWith('.json')) - Number(b.name.endsWith('.json')))
  for (const { name } of files) rmSync(join(dir, name), { force: true })
}

/** Delete a saved conversation. Missing file is a no-op. Returns the refreshed
 * session list. */
export function deleteSession(cwd: string, id: string): SessionSummary[] {
  removeSessionFiles(cwd, sanitizeId(id))
  return listSessions(cwd)
}

/** Rename a saved conversation in place. Returns the refreshed session list. */
export function renameSession(cwd: string, id: string, title: string): SessionSummary[] {
  const session = readSession(cwd, id)
  if (!session) return listSessions(cwd)
  session.title = title.trim().slice(0, 80) || session.title
  return writeSession(cwd, session)
}

/** Delete every saved conversation, including its backup and temporary copies. */
export function clearSessions(cwd: string): SessionSummary[] {
  removeSessionFiles(cwd)
  return listSessions(cwd)
}
