import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

type JsonCopy<T> =
  | { status: 'ok'; value: T; text: string }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: string }

type SavedJson<T> = JsonCopy<T> | { status: 'recovered'; value: T; reason: string }

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function jsonBackupPath(path: string): string {
  return `${path}.bak`
}

export function hasJsonFile(path: string): boolean {
  return existsSync(path) || existsSync(jsonBackupPath(path))
}

function readCopy<T>(path: string, isValid: (value: unknown) => value is T): JsonCopy<T> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT'
      ? { status: 'missing' }
      : { status: 'unreadable', reason: code ?? 'read failed' }
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    return { status: 'unreadable', reason: 'invalid JSON' }
  }
  return isValid(value)
    ? { status: 'ok', value, text }
    : { status: 'unreadable', reason: 'unexpected file contents' }
}

export function readSavedJson<T>(path: string, isValid: (value: unknown) => value is T): SavedJson<T> {
  const primary = readCopy(path, isValid)
  if (primary.status === 'ok') return primary

  const backup = readCopy(jsonBackupPath(path), isValid)
  const reason = primary.status === 'missing' ? 'file missing' : primary.reason
  if (backup.status === 'ok') return { status: 'recovered', value: backup.value, reason }
  if (backup.status === 'unreadable') {
    return { status: 'unreadable', reason: `${reason}; backup: ${backup.reason}` }
  }
  return primary
}

export function writeAtomically(path: string, text: string): void {
  // The temporary copy must be on the same filesystem for the rename to be atomic.
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, text, { encoding: 'utf8', flush: true })
    } finally {
      closeSync(fd)
    }
    renameSync(temp, path)
  } finally {
    try {
      rmSync(temp, { force: true })
    } catch (err) {
      console.warn(`[storage] could not remove temporary file ${temp}:`, err)
    }
  }
}

export function writeSavedJson(path: string, value: object, previous: SavedJson<unknown>): void {
  if (previous.status === 'unreadable') {
    throw new Error(`Cannot replace unreadable file ${path} (${previous.reason}); repair or move it first.`)
  }
  const text = JSON.stringify(value, null, 2) + '\n'
  // Only rotate a valid primary into the backup. A damaged primary must never
  // replace the copy that recovered it, even if the next write is interrupted.
  if (previous.status === 'ok') writeAtomically(jsonBackupPath(path), previous.text)
  writeAtomically(path, text)
}
