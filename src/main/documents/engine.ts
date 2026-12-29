import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DocumentError } from './errors'

/** One step of an OfficeCLI batch. */
export interface EngineCommand {
  command: 'set' | 'add' | 'remove' | 'move'
  path?: string
  parent?: string
  type?: string
  index?: number
  props?: Record<string, string>
}

export interface EngineNode {
  path: string
  type: string
  text?: string
  format: Record<string, unknown>
}

interface Envelope {
  success?: boolean
  data?: {
    results?: Array<EngineNode & { index?: number; success?: boolean; error?: string; output?: string; item?: EngineCommand }>
    errors?: Array<{ description?: string; path?: string; part?: string }>
  }
  error?: { error?: string; suggestion?: string }
}

const TIMEOUT_MS = 180_000

/** Only what the engine needs from this process's environment, plus its own home so
 * it never reads or writes the user's, never updates itself and never stays running. */
function engineEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'SystemRoot', 'windir', 'SystemDrive', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL']) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) env[key] = home
  env.OFFICECLI_SKIP_UPDATE = '1'
  env.OFFICECLI_NO_AUTO_RESIDENT = '1'
  return env
}

function failureOf(envelope: Envelope): string | null {
  const results = envelope.data?.results ?? []
  const failed = results.find((r) => r.success === false)
  if (failed) {
    const where = failed.item?.path ?? failed.item?.parent
    return `${failed.error ?? 'the operation failed'}${where ? ` (at ${where})` : ''}`
  }
  // The engine drops a property it does not know and reports success.
  const dropped = results.find((r) => r.output?.includes('UNSUPPORTED'))
  if (dropped) return dropped.output!
  if (envelope.success === false) return envelope.error?.error ?? 'the operation failed'
  return null
}

/**
 * Runs the pinned OfficeCLI binary. Arguments are passed as a list, never through
 * a shell, and nothing the model writes is ever interpreted as a command.
 */
export class Engine {
  constructor(
    private readonly binary: string,
    /** A private folder for the engine's home and its batch files. */
    private readonly workDir: string
  ) {}

  private async run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    if (!existsSync(this.binary)) {
      throw new DocumentError('The document engine is missing. Reinstall the app, or run `npm run fetch-officecli`.')
    }
    const home = join(this.workDir, 'home')
    await mkdir(home, { recursive: true })
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        this.binary,
        args,
        { env: engineEnv(home), timeout: TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') {
            reject(error)
            return
          }
          resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })
        }
      )
    }).catch((error: NodeJS.ErrnoException & { killed?: boolean }) => {
      if (error.killed) throw new DocumentError('The document engine took too long and was stopped.')
      const hint = process.platform === 'win32' && error.code === 'UNKNOWN'
        ? ' Windows Application Control can cause this error. If it blocked OfficeCLI, ask your administrator to approve the engine.'
        : ''
      throw new DocumentError(`The document engine could not run: ${error.message}.${hint}`)
    })
  }

  private async json(args: string[]): Promise<Envelope> {
    const { stdout, stderr } = await this.run([...args, '--json'])
    try {
      return JSON.parse(stdout) as Envelope
    } catch {
      throw new DocumentError(`The document engine gave no readable answer: ${(stderr || stdout).slice(0, 300)}`)
    }
  }

  async create(file: string): Promise<void> {
    const { code, stderr, stdout } = await this.run(['create', file])
    if (code !== 0) throw new DocumentError(`Could not create the file: ${(stderr || stdout).slice(0, 300)}`)
  }

  /** Apply all commands to the file, or none of them. */
  async batch(file: string, commands: EngineCommand[]): Promise<void> {
    if (commands.length === 0) return
    // A file, because a large batch does not fit on a command line.
    const input = join(this.workDir, `batch-${randomUUID()}.json`)
    await mkdir(this.workDir, { recursive: true })
    await writeFile(input, JSON.stringify(commands), 'utf8')
    try {
      const failure = failureOf(await this.json(['batch', file, '--input', input]))
      if (failure) throw new DocumentError(failure)
    } finally {
      await rm(input, { force: true })
    }
  }

  async query(file: string, selector: string): Promise<EngineNode[]> {
    const envelope = await this.json(['query', file, selector])
    const failure = failureOf(envelope)
    if (failure) throw new DocumentError(failure)
    return envelope.data?.results ?? []
  }

  /** Schema errors in the file, one line each. */
  async validate(file: string): Promise<string[]> {
    const envelope = await this.json(['validate', file])
    const errors = envelope.data?.errors
    if (errors) return errors.map((e) => `${e.part ?? ''} ${e.path ?? ''} ${e.description ?? ''}`.trim())
    const failure = failureOf(envelope)
    return failure ? [failure] : []
  }
}
