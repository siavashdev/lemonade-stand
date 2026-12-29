import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const PATH_FIELDS = ['path', 'source', 'destination'] as const

/** Whether a path names a file that usually holds secrets. */
export function isSecretPath(path: string): boolean {
  return path.toLowerCase().split(/[\\/]+/).map((part) =>
    process.platform === 'win32' ? part.split(':')[0].replace(/[ .]+$/, '') : part
  ).some((part) =>
    /^\.env(?:\.|$)/.test(part) ||
    /^(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|credentials\.json|secrets\.json)$/.test(part) ||
    /\.(?:pem|key|p12|pfx|ppk)$/.test(part)
  )
}

/** For the stock, single-root Filesystem entry only. The MCP server still enforces its roots. */
export async function needsSecretApproval(root: string, args: unknown): Promise<boolean> {
  if (!args || typeof args !== 'object') return false
  const values = args as Record<string, unknown>
  const paths = [...PATH_FIELDS.map((field) => values[field]), ...(Array.isArray(values.paths) ? values.paths : [])]
  for (const path of paths) {
    if (typeof path !== 'string') continue
    if (isSecretPath(path)) return true
    const expanded = path === '~' || path.startsWith('~/') ||
      (process.platform === 'win32' && path.startsWith('~\\'))
      ? join(homedir(), path.slice(1)) : path
    const candidate = isAbsolute(expanded) ? expanded : resolve(root, expanded)
    if (isSecretPath(candidate)) return true
    try {
      const canonical = await realpath(candidate)
      if (isSecretPath(canonical)) return true
      const info = await stat(canonical)
      if (info.isFile() && info.nlink > 1) return true
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      try {
        if (isSecretPath(join(await realpath(dirname(candidate)), basename(candidate)))) return true
      } catch (parentError) {
        if (!(parentError instanceof Error && 'code' in parentError && parentError.code === 'ENOENT')) throw parentError
      }
    }
  }
  return false
}
