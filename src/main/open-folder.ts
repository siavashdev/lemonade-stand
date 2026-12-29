import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export async function openFolderOnLinux(path: string): Promise<void> {
  const uri = pathToFileURL(resolve(path)).href
  await execFileAsync('xdg-open', [uri], { timeout: 10_000 })
}
