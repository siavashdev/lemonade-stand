import type { SessionCommand, SessionCommandResult, SessionSnapshot } from '@shared/session-protocol'
import type { RemoteStatus } from '@shared/remote'
import type { Recipe } from '@shared/types'

/** status 0: the request never reached the computer. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = ''
  }
}

let unreachable = (): void => {}
export function onUnreachable(listener: () => void): void {
  unreachable = listener
}

async function response(path: string, options?: RequestInit): Promise<Response> {
  let res: Response
  try {
    res = await fetch(path, options)
  } catch (error) {
    // A timeout says nothing about the network: the computer may just be busy.
    if (!(error instanceof DOMException)) unreachable()
    throw new ApiError('That didn’t reach your computer.', 0)
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string }
    throw new ApiError(body.error ?? `Request failed (${res.status}).`, res.status)
  }
  return res
}

export async function get<T>(path: string): Promise<T> {
  // A sleeping computer never answers. Writes are not timed: compaction can take minutes.
  return await (await response(path, { signal: AbortSignal.timeout(10_000) })).json() as T
}

export async function post<T>(path: string, body: object = {}): Promise<T> {
  return await (await response(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json() as T
}

export const snapshot = (): Promise<SessionSnapshot> => get('/api/sessions')
export const status = (): Promise<RemoteStatus> => get('/api/status')
export const recipes = (): Promise<Pick<Recipe, 'id' | 'name' | 'description'>[]> => get('/api/recipes')
export const command = (value: SessionCommand): Promise<SessionCommandResult> => post('/api/sessions/command', value)
