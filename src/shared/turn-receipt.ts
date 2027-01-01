import type { AgentEvent, TurnReceipt } from './types'

const MAX_ITEMS = 20
const FAILURE_TEXT_LIMIT = 180

function addUnique(receipt: TurnReceipt, key: 'files' | 'pages' | 'failures', value: string): void {
  const items = receipt[key]
  if (!items.includes(value)) {
    if (items.length >= MAX_ITEMS) receipt.truncated = true
    else items.push(value)
  }
}

function navigationUrl(args: unknown): string | undefined {
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown } catch { return undefined }
  }
  if (!value || typeof value !== 'object' || !('url' in value) || typeof value.url !== 'string') return undefined
  try {
    const url = new URL(value.url)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return undefined
  }
}

function objectArgs(args: unknown): Record<string, unknown> | undefined {
  if (typeof args === 'string') {
    try { args = JSON.parse(args) as unknown } catch { return undefined }
  }
  return args && typeof args === 'object' && !Array.isArray(args)
    ? args as Record<string, unknown>
    : undefined
}

export function recordTurnReceipt(
  current: TurnReceipt | undefined,
  event: Extract<AgentEvent, { type: 'tool_result' }>
): TurnReceipt {
  const receipt = current ?? { files: [], pages: [], failures: [] }
  const fileArgs = objectArgs(event.args)
  const qualifiedTool = `${event.server}__${event.tool}`
  const observedChange = event.fileChange &&
    (event.ok || event.fileChange.diff.length > 0 || Boolean(event.fileChange.undoToken))
  if (observedChange && event.fileChange?.path && event.fileChange.path !== qualifiedTool) {
    addUnique(receipt, 'files', event.fileChange.path)
  } else if (event.ok && fileArgs) {
    const directPathTools = new Set([
      'write_file', 'edit_file', 'append_file', 'create_directory', 'delete_file', 'delete_directory'
    ])
    if (directPathTools.has(event.tool) && typeof fileArgs.path === 'string') {
      addUnique(receipt, 'files', fileArgs.path)
    } else if (['copy_file', 'move_file'].includes(event.tool)) {
      for (const key of ['source', 'destination']) {
        const path = fileArgs[key]
        if (typeof path === 'string') addUnique(receipt, 'files', path)
      }
    }
  }
  if (event.ok && event.tool === 'browser_navigate') {
    const url = navigationUrl(fileArgs)
    if (url) addUnique(receipt, 'pages', url)
  }
  if (!event.ok) {
    const detail = event.preview.replace(/\s+/g, ' ').trim().slice(0, FAILURE_TEXT_LIMIT)
    addUnique(receipt, 'failures', `${event.server} → ${event.tool}: ${detail || 'call did not complete'}`)
  }
  return receipt
}
