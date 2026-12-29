import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { SessionBroadcast, SessionCommand } from '@shared/session-protocol'
import type { RemotePitchers, RemoteStatus, ModelAction, DownloadAction } from '@shared/remote'
import type { ForceStopResult, Recipe } from '@shared/types'
import type { SessionService } from '../sessions/service'
import { isPrivateIPv4, type ServerCertificate } from './certificates'
import type { ModelControl } from './models'
import { normalizeAddress, sameSubnet, type LanInterface } from './network'
import { PairingManager } from './pairing'
import * as x509 from '@peculiar/x509'

const COOKIE = '__Host-lemonade'
const MAX_BODY = 8 * 1024 * 1024
const MAX_PAIR_BODY = 4 * 1024
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

export interface RemoteServerOptions {
  address: string
  port: number
  setupPort: number
  certificate: ServerCertificate
  staticDir: string
  pairing: PairingManager
  sessions: SessionService
  iface?: LanInterface
  allowLoopback?: boolean
  onPairingChange?: () => void
  status?: () => Promise<RemoteStatus>
  recipes?: () => Pick<Recipe, 'id' | 'name' | 'description'>[]
  forceStop?: () => Promise<ForceStopResult>
  pitchers?: () => RemotePitchers
  runPitcher?: (id: string) => Promise<{ ok: boolean; error?: string }>
  cancelPitcher?: (id: string) => void
  undo?: (token: string) => Promise<void>
  transcribe?: (audio: string, mime: string, signal: AbortSignal) => Promise<string>
  models?: Pick<ModelControl, 'state' | 'start' | 'download' | 'changing'>
  log: (error: unknown) => void
}

export class RemoteServer {
  private https: Server | undefined
  private setup: Server | undefined
  private readonly streams = new Map<string, Set<ServerResponse>>()
  private readonly transcriptions = new Map<string, AbortController>()
  private unsubscribe: (() => void) | undefined
  private actualPort = 0
  private actualSetupPort = 0

  constructor(private readonly options: RemoteServerOptions) {}

  get port(): number { return this.actualPort }
  get setupPort(): number { return this.actualSetupPort }

  async start(): Promise<void> {
    this.https = createHttpsServer({ cert: this.options.certificate.certificate, key: this.options.certificate.key },
      (req, res) => void this.handle(req, res, true))
    this.actualPort = await listen(this.https, this.options.port, this.options.address)
    this.unsubscribe = this.options.sessions.subscribe((update) => this.broadcast(update))
  }

  async startSetup(): Promise<void> {
    if (this.setup) return
    const setup = createHttpServer((req, res) => void this.handle(req, res, false))
    this.setup = setup
    try {
      this.actualSetupPort = await listen(setup, this.options.setupPort, this.options.address)
    } catch (error) {
      this.setup = undefined
      throw error
    }
  }

  async stopSetup(): Promise<void> {
    if (this.setup) await close(this.setup)
    this.setup = undefined
  }

  async stop(): Promise<void> {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    for (const streams of this.streams.values()) for (const stream of streams) stream.end()
    this.streams.clear()
    for (const abort of this.transcriptions.values()) abort.abort()
    this.transcriptions.clear()
    await this.stopSetup()
    if (this.https) await close(this.https)
    this.https = undefined
  }

  revoke(id: string): void {
    for (const stream of this.streams.get(id) ?? []) stream.end()
    this.streams.delete(id)
    this.transcriptions.get(id)?.abort()
    this.transcriptions.delete(id)
  }

  private async handle(req: IncomingMessage, res: ServerResponse, secure: boolean): Promise<void> {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', CSP)
      res.setHeader('Cache-Control', 'no-store')
      const source = normalizeAddress(req.socket.remoteAddress)
      if (!this.allowedSource(source)) return this.error(res, 403, 'This address is not on the computer’s local network.')
      const url = new URL(req.url ?? '/', 'http://localhost')
      const port = secure ? this.actualPort : this.actualSetupPort
      if (!this.allowedHost(req.headers.host, port)) return this.error(res, 421, 'Unknown host.')
      if (req.headers.origin && !this.allowedOrigin(req.headers.origin, secure, port)) return this.error(res, 403, 'Unknown origin.')
      if (req.headers['sec-fetch-site'] === 'cross-site' && !opensPage(req, url.pathname)) return this.error(res, 403, 'Cross-site requests are not allowed.')
      if (!secure) return await this.setupRoute(url.pathname, res)
      if (url.pathname === '/api/pair' && req.method === 'POST') return await this.pair(req, res, source)
      if (url.pathname === '/api/pair/status' && req.method === 'POST') return await this.pairStatus(req, res, source)
      if (url.pathname === '/api/setup' && req.method === 'GET') return this.setupInfo(res)
      if (url.pathname === '/certificate.crt' || url.pathname === '/certificate.mobileconfig') return this.certificate(url.pathname, res)
      if (url.pathname === '/api/status' && req.method === 'GET') {
        const device = this.device(req)
        if (!device) return this.json(res, 200, { paired: false, hostname: this.options.certificate.hostname })
        this.refreshCookie(req, res)
        return this.json(res, 200, { ...(await this.options.status?.() ?? {}), paired: true, hostname: this.options.certificate.hostname })
      }
      if (url.pathname.startsWith('/api/')) {
        const device = this.device(req)
        if (!device) return this.error(res, 401, 'Pair this phone on the computer first.')
        if (!this.options.sessions.hasClient(device.id)) this.options.sessions.connect(device.id, randomUUID())
        this.refreshCookie(req, res)
        if (url.pathname === '/api/sessions' && req.method === 'GET') {
          return this.json(res, 200, this.options.sessions.connect(device.id, randomUUID()))
        }
        if (url.pathname === '/api/recipes' && req.method === 'GET') return this.json(res, 200, this.options.recipes?.() ?? [])
        if (url.pathname === '/api/pitchers' && req.method === 'GET') return this.json(res, 200, this.options.pitchers?.() ?? { pitchers: [], runningIds: [] })
        const pitcher = /^\/api\/pitchers\/([A-Za-z0-9_-]+)\/(run|stop)$/.exec(url.pathname)
        if (pitcher && req.method === 'POST') {
          if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
          if (pitcher[2] === 'run') {
            if (!this.options.runPitcher) return this.error(res, 503, 'Pitchers are unavailable.')
            return this.json(res, 200, await this.options.runPitcher(pitcher[1]))
          }
          if (!this.options.cancelPitcher) return this.error(res, 503, 'Pitchers are unavailable.')
          this.options.cancelPitcher(pitcher[1])
          return this.json(res, 200, { ok: true })
        }
        if (url.pathname === '/api/models' && req.method === 'GET') {
          if (!this.options.models) return this.error(res, 503, 'Models are unavailable.')
          return this.json(res, 200, await this.options.models.state())
        }
        const change = /^\/api\/models\/(load|unload|download|pause|cancel)$/.exec(url.pathname)
        if (change && req.method === 'POST') {
          if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
          if (!this.options.models) return this.error(res, 503, 'Models are unavailable.')
          const body = await this.body(req)
          if (typeof body.id !== 'string' || !body.id) return this.error(res, 400, 'Choose a model.')
          const action = change[1] as ModelAction | DownloadAction
          return this.json(res, 200, action === 'load' || action === 'unload'
            ? await this.options.models.start(action, body.id)
            : await this.options.models.download(action, body.id))
        }
        if (url.pathname === '/api/undo' && req.method === 'POST') {
          if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
          const body = await this.body(req)
          if (typeof body.token !== 'string' || !this.options.undo) return this.error(res, 400, 'Invalid undo token.')
          await this.options.undo(body.token)
          return this.json(res, 200, { ok: true })
        }
        if (url.pathname === '/api/transcribe' && req.method === 'POST') {
          if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
          const body = await this.body(req)
          if (typeof body.audio !== 'string' || body.audio.length > 6 * 1024 * 1024 || body.mime !== 'audio/wav' || !this.options.transcribe) return this.error(res, 400, 'Invalid audio.')
          const abort = new AbortController()
          this.transcriptions.get(device.id)?.abort()
          this.transcriptions.set(device.id, abort)
          try { return this.json(res, 200, { text: await this.options.transcribe(body.audio, body.mime, abort.signal) }) }
          catch (error) { if (abort.signal.aborted) return this.json(res, 200, { text: '' }); throw error }
          finally { if (this.transcriptions.get(device.id) === abort) this.transcriptions.delete(device.id) }
        }
        if (url.pathname === '/api/transcribe/cancel' && req.method === 'POST') {
          if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
          this.transcriptions.get(device.id)?.abort()
          return this.json(res, 200, { ok: true })
        }
        if (url.pathname === '/api/force-stop' && req.method === 'POST') {
          if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
          if (!this.options.forceStop) return this.error(res, 503, 'Force stop is unavailable.')
          return this.json(res, 200, await this.options.forceStop())
        }
        if (url.pathname === '/api/sessions/command' && req.method === 'POST') {
          if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
          const body = await this.body(req)
          const command = body as SessionCommand
          const denied = this.commandDenied(device.id, command)
          if (denied) return this.error(res, 403, denied)
          return this.json(res, 200, await this.options.sessions.command(device.id, command, 'phone'))
        }
        if (url.pathname === '/api/events' && req.method === 'GET') {
          // A reconnect reuses the original URL, so the header is the newer cursor.
          return this.events(res, device.id, req.headers['last-event-id'] ?? url.searchParams.get('after'))
        }
        return this.error(res, 404, 'Not found.')
      }
      return await this.static(url.pathname, res)
    } catch (error) {
      if (error instanceof RequestError) return this.error(res, error.status, error.message)
      this.options.log(error)
      if (!res.headersSent) this.error(res, 500, 'Phone access could not handle that request.')
      else res.end()
    }
  }

  private async setupRoute(path: string, res: ServerResponse): Promise<void> {
    if (!this.options.pairing.current()) return this.error(res, 404, 'Pairing is not open.')
    if (path === '/api/setup') return this.setupInfo(res)
    if (path === '/certificate.crt' || path === '/certificate.mobileconfig') return this.certificate(path, res)
    if (path === '/setup' || path.startsWith('/assets/')) return this.static(path, res)
    return this.error(res, 404, 'Not found.')
  }

  private setupInfo(res: ServerResponse): void {
    this.json(res, 200, {
      hostname: this.options.certificate.hostname, fingerprint: this.options.certificate.fingerprint,
      certificate: '/certificate.crt', profile: '/certificate.mobileconfig'
    })
  }

  private certificate(path: string, res: ServerResponse): void {
    if (path.endsWith('.crt')) {
      res.setHeader('Content-Type', 'application/x-x509-ca-cert')
      res.setHeader('Content-Disposition', 'attachment; filename="lemonade-stand-ca.crt"')
      res.end(this.options.certificate.ca)
      return
    }
    const cert = new x509.X509Certificate(this.options.certificate.ca)
    const profileId = uuid(this.options.certificate.ca, 'profile')
    const rootId = uuid(this.options.certificate.ca, 'root')
    const data = Buffer.from(cert.rawData).toString('base64')
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>PayloadType</key><string>Configuration</string><key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>com.lemonadestand.phone-ca</string>
<key>PayloadUUID</key><string>${profileId}</string><key>PayloadDisplayName</key><string>Lemonade Stand phone access</string>
<key>PayloadDescription</key><string>Trusts only this computer and private LAN addresses.</string>
<key>PayloadContent</key><array><dict>
<key>PayloadType</key><string>com.apple.security.root</string><key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>com.lemonadestand.phone-ca.root</string>
<key>PayloadUUID</key><string>${rootId}</string><key>PayloadDisplayName</key><string>${xmlEscape(this.options.certificate.hostname)}</string>
<key>PayloadContent</key><data>${data}</data>
</dict></array></dict></plist>`
    res.setHeader('Content-Type', 'application/x-apple-aspen-config')
    res.setHeader('Content-Disposition', 'attachment; filename="lemonade-stand-ca.mobileconfig"')
    res.end(xml)
  }

  private async pair(req: IncomingMessage, res: ServerResponse, source: string): Promise<void> {
    if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
    const body = await this.body(req, MAX_PAIR_BODY)
    if (typeof body.code !== 'string') return this.error(res, 400, 'Enter the pairing code.')
    const result = this.options.pairing.request(body.code, source, typeof body.name === 'string' ? body.name : undefined)
    if (!result) return this.error(res, 403, 'The code is wrong, expired, or already used.')
    this.options.onPairingChange?.()
    this.json(res, 200, result)
  }

  private async pairStatus(req: IncomingMessage, res: ServerResponse, source: string): Promise<void> {
    if (!req.headers.origin) return this.error(res, 403, 'An origin is required.')
    const body = await this.body(req, MAX_PAIR_BODY)
    if (typeof body.code !== 'string' || typeof body.requestId !== 'string') return this.error(res, 400, 'Invalid pairing request.')
    const result = this.options.pairing.status(body.code, body.requestId, source)
    if (!result) return this.error(res, 403, 'The pairing request expired.')
    if (result.token) {
      res.setHeader('Set-Cookie', `${COOKIE}=${result.token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000`)
    }
    this.json(res, 200, { status: result.status })
  }

  private commandDenied(deviceId: string, command: SessionCommand): string | undefined {
    if (!command || typeof command !== 'object' || !('type' in command)) return 'Invalid command.'
    const allowed = new Set(['create', 'select', 'open', 'send', 'influence', 'cancel', 'patch', 'answer', 'compact', 'breakdown', 'retry_save', 'rename', 'claim_returned'])
    if (!allowed.has(command.type)) return 'This action is only available on the computer.'
    if (command.type === 'send' && this.options.models?.changing) return 'A model is still loading. Send once it is ready.'
    const session = this.options.sessions.snapshot(deviceId).sessions.find((s) => s.id === command.sessionId)
    if (command.type === 'patch') {
      if (command.patch?.permissionMode === 'allow-all') return 'Allow all is only available on the computer.'
      if (command.patch && Object.keys(command.patch).some((key) => !['mode', 'permissionMode', 'plan'].includes(key))) return 'This setting is only available on the computer.'
    }
    if (command.type === 'answer') {
      if (command.kind === 'approval') {
        if (command.decision === 'always-server') return 'Whole-server grants are only available on the computer.'
        if (session?.approvals.find((p) => p.id === command.id)?.explicit && command.decision !== 'deny') return 'This path needs approval on the computer. You can deny it here.'
      }
      if (command.kind === 'pitcher' && command.result?.saved) return 'Saving a scheduled task is only available on the computer.'
    }
    return undefined
  }

  private device(req: IncomingMessage) {
    return this.options.pairing.authenticate(this.token(req))
  }

  private token(req: IncomingMessage): string | undefined {
    return req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
  }

  private refreshCookie(req: IncomingMessage, res: ServerResponse): void {
    const token = this.token(req)
    if (token) res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000`)
  }

  private events(res: ServerResponse, deviceId: string, after: string | string[] | undefined | null): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
    res.write('retry: 2000\n\n')
    this.options.sessions.connect(deviceId, randomUUID())
    const snapshot = this.options.sessions.snapshot(deviceId)
    const cursor = Number(Array.isArray(after) ? after[0] : after ?? 0)
    const replay = Number.isFinite(cursor) && cursor > 0 ? this.options.sessions.replayAfter(cursor) : []
    if (!cursor || cursor > snapshot.sequence || (cursor < snapshot.sequence && (!replay.length || replay[0].sequence > cursor + 1))) {
      res.write(`id: ${snapshot.sequence}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`)
    } else for (const update of replay) if (!update.target || update.target === deviceId) this.writeEvent(res, update)
    const streams = this.streams.get(deviceId) ?? new Set<ServerResponse>()
    streams.add(res)
    this.streams.set(deviceId, streams)
    // A real event, unlike an SSE comment, lets the phone notice when the pings stop.
    const heartbeat = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 15_000)
    res.on('close', () => {
      clearInterval(heartbeat)
      streams.delete(res)
      if (!streams.size) this.options.sessions.disconnect(deviceId)
    })
  }

  private broadcast(update: SessionBroadcast): void {
    for (const [id, streams] of this.streams) {
      if (update.target && update.target !== id) continue
      for (const stream of streams) this.writeEvent(stream, update)
    }
  }

  private writeEvent(res: ServerResponse, update: SessionBroadcast): void {
    res.write(`id: ${update.sequence}\ndata: ${JSON.stringify(update)}\n\n`)
  }

  private async static(path: string, res: ServerResponse): Promise<void> {
    const route = path === '/' || path === '/pair' || path === '/setup'
    const asset = path.startsWith('/assets/') || ['/manifest.webmanifest', '/icon.png', '/icon.svg', '/sw.js'].includes(path)
    if (!route && !asset) return this.error(res, 404, 'Not found.')
    const file = resolve(this.options.staticDir, route ? 'index.html' : `.${path}`)
    const rel = relative(this.options.staticDir, file)
    if (rel.startsWith('..') || isAbsolute(rel)) return this.error(res, 404, 'Not found.')
    try {
      const data = await readFile(file)
      const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' }
      res.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream')
      res.end(data)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.error(res, 404, 'The phone app has not been built.')
      throw error
    }
  }

  private allowedSource(source: string): boolean {
    if (this.options.allowLoopback && source === '127.0.0.1') return true
    if (!isPrivateIPv4(source)) return false
    return !this.options.iface || sameSubnet(source, this.options.iface)
  }

  private allowedHost(host: string | undefined, port: number): boolean {
    if (!host) return false
    const value = host.toLowerCase()
    return value === `${this.options.certificate.hostname}:${port}` || value === `${this.options.address}:${port}`
  }

  private allowedOrigin(origin: string, secure: boolean, port: number): boolean {
    const scheme = secure ? 'https' : 'http'
    return origin === `${scheme}://${this.options.certificate.hostname}:${port}` || origin === `${scheme}://${this.options.address}:${port}`
  }

  private async body(req: IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(400, 'Expected JSON.')
    if (Number(req.headers['content-length']) > limit) throw new RequestError(413, 'Request is too large.')
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += data.length
      if (size > limit) throw new RequestError(413, 'Request is too large.')
      chunks.push(data)
    }
    let value: unknown
    try { value = JSON.parse(Buffer.concat(chunks).toString()) } catch { throw new RequestError(400, 'Invalid JSON.') }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, 'Expected a JSON object.')
    return value as Record<string, unknown>
  }

  private json(res: ServerResponse, status: number, value: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(value))
  }

  private error(res: ServerResponse, status: number, message: string): void {
    this.json(res, status, { error: message })
  }
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

/** A link or the installed app's icon can arrive as cross-site. Showing a page changes
 * nothing; the API stays same-origin. A service worker re-fetching a navigation sends
 * the destination as "empty" rather than "document". */
function opensPage(req: IncomingMessage, path: string): boolean {
  const destination = req.headers['sec-fetch-dest']
  return req.method === 'GET' && !path.startsWith('/api/') &&
    req.headers['sec-fetch-mode'] === 'navigate' && (destination === 'document' || destination === 'empty')
}

function uuid(value: string, label: string): string {
  const hash = createHash('sha256').update(`${label}:${value}`).digest('hex').slice(0, 32)
  const id = `${hash.slice(0, 12)}4${hash.slice(13, 16)}${(8 + (parseInt(hash[16], 16) & 3)).toString(16)}${hash.slice(17)}`
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
}

function xmlEscape(value: string): string {
  return value.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!)
}

async function listen(server: Server, port: number, address: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, address, resolve)
  })
  return (server.address() as AddressInfo).port
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}
