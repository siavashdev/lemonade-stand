import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

function scan(path: string): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith('.') || /\.(part|partial|tmp|crdownload)$/i.test(entry.name)) continue
    try {
      const stat = lstatSync(join(path, entry.name))
      if (stat.isFile()) files.set(entry.name, `${stat.size}:${stat.mtimeMs}`)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
  }
  return files
}

/** Track arrivals, not edits. A file must be unchanged across two polls. */
export class FolderWatch {
  private seen: Map<string, string> | undefined
  private pending = new Map<string, string>()

  constructor(readonly path: string) {}

  poll(suppress: boolean): string[] {
    let current: Map<string, string>
    try {
      current = scan(this.path)
    } catch (error) {
      this.seen = undefined
      this.pending.clear()
      throw error
    }
    if (!this.seen || suppress) {
      this.seen = current
      this.pending.clear()
      return []
    }
    const arrived: string[] = []
    for (const name of this.seen.keys()) if (!current.has(name)) this.seen.delete(name)
    for (const name of this.pending.keys()) if (!current.has(name)) this.pending.delete(name)
    for (const [name, fingerprint] of current) {
      if (this.seen.has(name)) continue
      if (this.pending.get(name) === fingerprint) {
        arrived.push(join(this.path, name))
        this.seen.set(name, fingerprint)
        this.pending.delete(name)
      } else this.pending.set(name, fingerprint)
    }
    return arrived
  }
}
