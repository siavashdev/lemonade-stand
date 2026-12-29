import { isIP } from 'node:net'

/** Real-model evaluations only ever talk to a server on this computer. */
export function assertLoopbackEndpoint(value: string, model: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('LEMONADE_EVAL_BASE_URL must be a local Lemonade HTTP endpoint.')
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!['localhost', '::1'].includes(hostname) && !(isIP(hostname) === 4 && hostname.startsWith('127.'))) {
    throw new Error('Real-model evaluation is local-only; use localhost, 127.0.0.0/8, or ::1.')
  }
  if (!model) throw new Error('Set LEMONADE_EVAL_MODEL to a downloaded local chat model.')
}
