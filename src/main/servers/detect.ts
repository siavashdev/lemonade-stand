// Works out what kind of server is at an address.
import type { ServerKind } from '@shared/servers'
import { serverRoot } from './types'

export interface Detected {
  kind: ServerKind
  /** The base URL to use for this server. */
  baseUrl: string
}

/** The address requests go to for a server of this kind. A path the user gave is
 * kept, except for Ollama, whose OpenAI routes are always under /v1. */
export function baseUrlFor(kind: ServerKind, url: string): string {
  const trimmed = url.replace(/\/+$/, '')
  if (kind === 'ollama') return `${serverRoot(trimmed)}/v1`
  let path = '/'
  try {
    path = new URL(trimmed).pathname
  } catch {
    return trimmed
  }
  if (path !== '/') return trimmed
  return `${trimmed}${kind === 'lemonade' ? '/api/v1' : '/v1'}`
}

interface Reply {
  status: number
  text: string
}

async function probe(url: string, headers: Record<string, string>): Promise<Reply | null> {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(3000) })
    return { status: response.status, text: await response.text() }
  } catch {
    return null
  }
}

function json(reply: Reply): Record<string, unknown> | null {
  if (reply.status < 200 || reply.status >= 300) return null
  try {
    const body = JSON.parse(reply.text) as unknown
    return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const refused = (reply: Reply): boolean => reply.status === 401 || reply.status === 403

/**
 * Null when the server can't be identified: unreachable, refusing the key, still
 * starting, or not a model server.
 *
 * The order matters. Lemonade also answers Ollama's routes, and other servers
 * have health endpoints, so Lemonade is told apart by what its health reports.
 */
export async function detectServer(
  url: string,
  headers: Record<string, string>
): Promise<Detected | null> {
  const lemonade = baseUrlFor('lemonade', url)
  const health = await probe(`${lemonade}/health`, headers)
  if (!health || refused(health)) return null
  const report = json(health)
  if (report && ('all_models_loaded' in report || 'model_loaded' in report)) {
    return { kind: 'lemonade', baseUrl: lemonade }
  }

  const root = await probe(`${serverRoot(url)}/`, headers)
  if (!root || refused(root)) return null
  if (root.status === 200 && root.text.startsWith('Ollama is running')) {
    return { kind: 'ollama', baseUrl: baseUrlFor('ollama', url) }
  }

  // The given path first, then /v1: an address left over from Lemonade ends in /api/v1.
  for (const base of new Set([baseUrlFor('openai', url), `${serverRoot(url)}/v1`])) {
    const list = await probe(`${base}/models`, headers)
    if (!list || refused(list)) return null
    if (Array.isArray(json(list)?.data)) return { kind: 'openai', baseUrl: base }
  }
  return null
}
