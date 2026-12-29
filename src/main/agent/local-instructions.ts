import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export const MAX_INSTRUCTION_LENGTH = 8_000

export function readProjectNotes(root: string): string {
  try {
    const directory = realpathSync(root)
    const path = join(directory, 'AGENTS.md')
    if (lstatSync(path).isSymbolicLink()) throw new Error('AGENTS.md must not be a symbolic link')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_INSTRUCTION_LENGTH) {
        throw new Error(`AGENTS.md must be a regular file of at most ${MAX_INSTRUCTION_LENGTH} bytes with no other hard links`)
      }
      const buffer = Buffer.alloc(MAX_INSTRUCTION_LENGTH + 1)
      let count = 0
      while (count < buffer.length) {
        const read = readSync(fd, buffer, count, buffer.length - count, null)
        if (read === 0) break
        count += read
      }
      if (count > MAX_INSTRUCTION_LENGTH) throw new Error('AGENTS.md grew while being read')
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, count)).trim()
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  }
}
