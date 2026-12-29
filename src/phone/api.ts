import type { SessionCommand, SessionCommandResult, SessionSnapshot } from '@shared/session-protocol'
import type { RemoteStatus } from '@shared/remote'
import type { Recipe } from '@shared/types'

async function response(path: string, options?: RequestInit): Promise<Response> {
  const res = await fetch(path, options)
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error ?? `Request failed (${res.status}).`)
  }
  return res
}

export async function get<T>(path: string): Promise<T> {
  return await (await response(path)).json() as T
}

export async function post<T>(path: string, body: object = {}): Promise<T> {
  return await (await response(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json() as T
}

export const snapshot = (): Promise<SessionSnapshot> => get('/api/sessions')
export const status = (): Promise<RemoteStatus> => get('/api/status')
export const recipes = (): Promise<Pick<Recipe, 'id' | 'name' | 'description'>[]> => get('/api/recipes')
export const command = (value: SessionCommand): Promise<SessionCommandResult> => post('/api/sessions/command', value)
