// Where documents may be read and written. Originals are never changed: every new
// or edited file goes to <allowed folder>/<chat name>/output/.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DocumentError } from './errors'
import type { ChatContext } from './protocol'

export type { ChatContext }

const MARKER = '.lemonade-chat.json'
export const OUTPUT_DIR = 'output'

/** Ties a chat folder to its chat, and each output to the file it came from. */
interface Marker {
  session: string
  files: Record<string, string | null>
}

/** A folder or file name that every supported system accepts. */
export function safeName(name: string): string {
  let safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim()
  safe = safe.slice(0, 80).replace(/[. ]+$/, '').replace(/^[. ]+/, '')
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(safe)) safe = `_${safe}`
  return safe
}

export function outputName(requested: string, extension: '.docx' | '.xlsx'): string {
  const name = safeName(basename(requested.replace(/\\/g, '/'))) || 'Document'
  const current = extname(name).toLowerCase()
  const stem = ['.docx', '.xlsx', '.dotx', '.doc', '.xls', '.md', '.txt'].includes(current) ? name.slice(0, -current.length) : name
  return `${stem}${extension}`
}

export function isInside(folder: string, path: string): boolean {
  const rel = relative(folder, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export const hashOf = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

export async function fileHash(path: string | null): Promise<string | null> {
  if (!path || !existsSync(path)) return null
  return hashOf(await readFile(path))
}

/** Office and LibreOffice leave a lock file beside a document that is open. */
export function isOpenElsewhere(path: string): boolean {
  const name = basename(path)
  return [`~$${name}`, `~$${name.slice(2)}`, `.~lock.${name}#`].some((lock) => existsSync(join(dirname(path), lock)))
}

async function readMarker(folder: string): Promise<Marker | null> {
  try {
    const value = JSON.parse(await readFile(join(folder, MARKER), 'utf8')) as Marker
    return typeof value?.session === 'string' ? { session: value.session, files: value.files ?? {} } : null
  } catch {
    return null
  }
}

async function writeAtomically(path: string, data: Buffer | string): Promise<void> {
  const partial = `${path}.partial-${randomUUID().slice(0, 8)}`
  try {
    await writeFile(partial, data)
    await rename(partial, path)
  } finally {
    await rm(partial, { force: true })
  }
}

export interface Target {
  path: string
  /** The file the change starts from, or null for a new one. */
  base: string | null
  /** The original this output was made from, if any. */
  source: string | null
  /** An earlier copy of the original is being changed, not the original. */
  continued: boolean
}

export interface Written {
  /** Put back what was there before, if nobody has changed the file since. */
  restore: () => Promise<void>
}

export class Workspace {
  /** The folder with links resolved, which is what resolved file paths start with. */
  private resolved?: string

  constructor(readonly root: string) {}

  private async realRoot(): Promise<string> {
    try {
      this.resolved = await realpath(this.root)
      return this.resolved
    } catch {
      throw new DocumentError(`The Documents folder ${this.root} does not exist. Choose it again in the Pantry.`)
    }
  }

  /** A path as shown to the model: relative to the allowed folder when inside it. */
  display(path: string): string {
    const rel = relative(this.resolved ?? resolve(this.root), path)
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path
  }

  /** Whether a resolved path is one of the chat's attachments. */
  async isAttachment(path: string, context: ChatContext): Promise<boolean> {
    const attached = await Promise.all(context.attachments.map((a) => realpath(a).catch(() => a)))
    return attached.includes(path)
  }

  /** This chat's folder: the one it already has, or the name it will get. */
  async chatFolder(context: ChatContext): Promise<{ path: string; marker: Marker | null }> {
    const root = await this.realRoot()
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const marker = await readMarker(join(root, entry.name))
      if (marker?.session === context.sessionId) return { path: join(root, entry.name), marker }
    }
    const name = safeName(context.chatName) || 'Chat'
    let path = join(root, name)
    for (let n = 2; existsSync(path); n++) path = join(root, `${name} (${n})`)
    return { path, marker: null }
  }

  async outputFolder(context: ChatContext): Promise<string> {
    return join((await this.chatFolder(context)).path, OUTPUT_DIR)
  }

  /** The real path of a file the chat may read, from an absolute or relative name. */
  async resolveReadable(path: unknown, context: ChatContext): Promise<string> {
    if (typeof path !== 'string' || !path.trim()) throw new DocumentError('Give a file path.')
    const root = await this.realRoot()
    const folder = (await this.chatFolder(context)).path
    const wanted = path.trim().replace(/^["']|["']$/g, '')
    const name = basename(wanted.replace(/\\/g, '/')).toLowerCase()
    const candidates = isAbsolute(wanted)
      ? [wanted]
      : [
          join(folder, OUTPUT_DIR, wanted),
          join(folder, wanted),
          join(root, wanted),
          ...context.attachments.filter((a) => basename(a).toLowerCase() === name)
        ]
    for (const candidate of candidates) {
      let real: string
      try {
        real = await realpath(candidate)
        if (!(await stat(real)).isFile()) continue
      } catch {
        continue
      }
      const attached = await this.isAttachment(real, context)
      if (isInside(root, real) || attached) return real
      throw new DocumentError(`${wanted} is outside the folder the Documents tool may use (${this.root}). Attach it to the chat, or move it into that folder.`)
    }
    const known = [...context.attachments, ...(await readdir(join(folder, OUTPUT_DIR)).catch(() => []))]
    throw new DocumentError(`There is no file ${wanted}.${known.length ? ` Files in this chat: ${known.slice(0, 10).join(', ')}.` : ''}`)
  }

  /** Where a change to `source` (or a new file called `requested`) should be written. */
  async target(source: string | null, requested: string, extension: '.docx' | '.xlsx', context: ChatContext): Promise<Target> {
    const { path: folder, marker } = await this.chatFolder(context)
    const output = join(folder, OUTPUT_DIR)
    const files = marker?.files ?? {}
    if (source && dirname(source) === output) {
      return { path: source, base: source, source: files[basename(source)] ?? null, continued: false }
    }
    const name = outputName(requested, extension)
    if (source) {
      const earlier = Object.keys(files).find((f) => files[f] === source && existsSync(join(output, f)))
      if (earlier) return { path: join(output, earlier), base: join(output, earlier), source, continued: true }
    } else if (name in files && files[name] === null) {
      // Writing a file this chat already made updates it.
      return { path: join(output, name), base: null, source: null, continued: false }
    }
    const stem = name.slice(0, -extension.length)
    let candidate = name
    for (let n = 2; existsSync(join(output, candidate)) || candidate in files; n++) candidate = `${stem} (${n})${extension}`
    return { path: join(output, candidate), base: source, source, continued: false }
  }

  /**
   * Write a result into the chat folder. The previous version is kept in
   * `backups`, so the write can be undone.
   */
  async write(target: Target, data: Buffer, context: ChatContext, backups: string): Promise<Written> {
    const root = await this.realRoot()
    const output = dirname(target.path)
    const folder = dirname(output)
    if (isOpenElsewhere(target.path)) {
      throw new DocumentError(`${basename(target.path)} is open in another program. Close it and try again.`)
    }
    await mkdir(output, { recursive: true })
    if (!isInside(root, await realpath(output))) throw new DocumentError('The chat folder is outside the Documents folder.')
    const existed = await lstat(target.path).catch(() => null)
    if (existed?.isSymbolicLink()) throw new DocumentError(`${target.path} is a link, so it was not replaced.`)
    let backup: string | null = null
    if (existed) {
      await mkdir(backups, { recursive: true })
      backup = join(backups, `${randomUUID()}${extname(target.path)}`)
      await copyFile(target.path, backup)
    }
    const marker = (await readMarker(folder)) ?? { session: context.sessionId, files: {} }
    const name = basename(target.path)
    const previous = name in marker.files ? marker.files[name] : undefined
    marker.files[name] = target.source
    await writeAtomically(join(folder, MARKER), JSON.stringify(marker, null, 2))
    await writeAtomically(target.path, data)
    const written = hashOf(data)

    return {
      restore: async () => {
        if ((await fileHash(target.path)) !== written) {
          throw new DocumentError(`Cannot undo ${name}: it changed after the agent saved it.`)
        }
        if (isOpenElsewhere(target.path)) throw new DocumentError(`Cannot undo ${name}: it is open in another program.`)
        if (backup) await writeAtomically(target.path, await readFile(backup))
        else await rm(target.path)
        const current = (await readMarker(folder)) ?? marker
        if (previous === undefined) delete current.files[name]
        else current.files[name] = previous
        await writeAtomically(join(folder, MARKER), JSON.stringify(current, null, 2))
      }
    }
  }
}
