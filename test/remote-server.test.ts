import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AgentEvent, ChatMessage, ContextBreakdown, StoredSession, TurnOptions } from '../src/shared/types'
import { SessionService } from '../src/main/sessions/service'
import { CertificateManager, type AuthorityRecord } from '../src/main/remote/certificates'
import { PairingManager, type DeviceRecord } from '../src/main/remote/pairing'
import { RemoteServer, type RemoteServerOptions } from '../src/main/remote/server'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

function service() {
  const stored = new Map<string, StoredSession>()
  let emit: ((e: AgentEvent) => void) | undefined
  const history = {
    list: () => [...stored.values()],
    read: (id: string) => stored.get(id) ?? null,
    write: (s: StoredSession) => { stored.set(s.id, s); return history.list() },
    delete: (id: string) => { stored.delete(id); return history.list() },
    rename: (id: string, title: string) => { const s = stored.get(id); if (s) stored.set(id, { ...s, title }); return history.list() },
    clear: () => { stored.clear(); return [] }
  }
  const sessions = new SessionService({
    history, model: () => 'test', roots: () => [], recipes: () => [], suggestTitle: async () => '',
    compact: async () => null, breakdown: async () => ({ usedTokens: 0 } as ContextBreakdown),
    run: async (_id, _messages, _options, callback) => { emit = callback },
    influence: () => true, cancel: () => true, permission: () => {}, answer: () => true, log: () => {}
  })
  sessions.connect('desktop', 'a')
  return { sessions, emit: (event: AgentEvent) => emit?.(event) }
}

async function harness(allowLoopback = true, extra: Partial<RemoteServerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lemonade-remote-test-'))
  writeFileSync(join(dir, 'index.html'), '<html>phone</html>')
  let authority: AuthorityRecord | null = null
  const manager = new CertificateManager({ read: () => authority, write: (v) => { authority = v } }, {
    encrypt: (v) => Buffer.from(v).toString('base64'), decrypt: (v) => Buffer.from(v, 'base64').toString()
  }, 'test')
  const cert = await manager.leaf('127.0.0.1')
  let devices: DeviceRecord[] = []
  const pairing = new PairingManager({ read: () => devices, write: (v) => { devices = v } })
  const { sessions, emit } = service()
  const server = new RemoteServer({ address: '127.0.0.1', port: 0, setupPort: 0, certificate: cert, staticDir: dir, pairing, sessions, allowLoopback, log: () => {}, ...extra })
  await server.start()
  cleanups.push(async () => { await server.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { server, pairing, cert, sessions, emit }
}

function call(port: number, path: string, opts: { secure?: boolean; method?: string; body?: object; headers?: Record<string,string>; ca?: string; hostname?: string } = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const headers = { Host: `127.0.0.1:${port}`, ...opts.headers }
    const request = opts.secure
      ? httpsRequest({ hostname: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers, ca: opts.ca, servername: opts.hostname, rejectUnauthorized: true }, done)
      : httpRequest({ hostname: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers }, done)
    function done(res: import('node:http').IncomingMessage): void {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    }
    request.on('error', reject)
    if (opts.body) request.write(JSON.stringify(opts.body))
    request.end()
  })
}

const json = (body: string): Record<string, unknown> => JSON.parse(body) as Record<string, unknown>

function paired(pairing: PairingManager): { code: string; cookie: string } {
  const p = pairing.begin()
  const request = pairing.request(p.code, '127.0.0.1')!
  pairing.approve()
  return { code: p.code, cookie: `__Host-lemonade=${pairing.status(p.code, request.requestId, '127.0.0.1')!.token}` }
}

describe('LAN HTTPS server', () => {
  it('exposes only the public setup page over HTTP, and only while pairing', async () => {
    const { server, pairing } = await harness()
    await server.startSetup()
    expect((await call(server.setupPort, '/setup')).status).toBe(404)
    pairing.begin()
    const setup = await call(server.setupPort, '/setup')
    expect(setup.status).toBe(200)
    expect(setup.body).toContain('phone')
    expect((await call(server.setupPort, '/api/sessions')).status).toBe(404)
    const cert = await call(server.setupPort, '/certificate.crt')
    expect(cert.body).toContain('BEGIN CERTIFICATE')
    expect(cert.body).not.toContain('PRIVATE KEY')
  })

  it('pairs once, authenticates with a cookie, and rejects bad Host and Origin', async () => {
    const { server, pairing, cert } = await harness()
    const origin = `https://127.0.0.1:${server.port}`
    const p = pairing.begin()
    const opts = { secure: true, ca: cert.ca, hostname: cert.hostname, headers: { Origin: origin, 'Content-Type': 'application/json' } }
    expect((await call(server.port, '/api/sessions', opts)).status).toBe(401)
    const requested = await call(server.port, '/api/pair', { ...opts, method: 'POST', body: { code: p.code } })
    expect(requested.status).toBe(200)
    const requestId = String(json(requested.body).requestId)
    pairing.approve()
    const approved = await call(server.port, '/api/pair/status', { ...opts, method: 'POST', body: { code: p.code, requestId } })
    expect(approved.status).toBe(200)
    const cookie = String(approved.headers['set-cookie']).split(';')[0]
    expect(cookie).toContain('__Host-lemonade=')
    expect(String(approved.headers['set-cookie'])).toContain('HttpOnly')
    expect(String(approved.headers['set-cookie'])).toContain('SameSite=Strict')
    expect((await call(server.port, '/api/sessions', { ...opts, headers: { ...opts.headers, Cookie: cookie } })).status).toBe(200)
    expect((await call(server.port, '/api/sessions', { ...opts, headers: { ...opts.headers, Host: 'evil.test' } })).status).toBe(421)
    expect((await call(server.port, '/api/sessions/command', { ...opts, method: 'POST', body: { type: 'remove', sessionId: 'a', fallbackId: 'b' }, headers: { ...opts.headers, Cookie: cookie, Origin: 'https://evil.test' } })).status).toBe(403)
    expect((await call(server.port, '/api/sessions/command', { ...opts, method: 'POST', body: { type: 'remove', sessionId: 'a', fallbackId: 'b' }, headers: { ...opts.headers, Cookie: cookie } })).status).toBe(403)
  })

  it('sends a fresh snapshot to a phone whose cursor is from an earlier run', async () => {
    const { server, pairing, cert } = await harness()
    const { cookie } = paired(pairing)
    const firstEvent = (path: string, headers: Record<string, string>): Promise<string> => new Promise((resolve, reject) => {
      const request = httpsRequest({ hostname: '127.0.0.1', port: server.port, path, ca: cert.ca, servername: cert.hostname,
        headers: { Host: `127.0.0.1:${server.port}`, Cookie: cookie, ...headers } }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          text += chunk
          if (/^id: /m.test(text) && text.endsWith('\n\n')) { resolve(text); request.destroy() }
        })
      })
      request.on('error', reject)
      request.end()
    })
    expect(await firstEvent(`/api/events?after=${Number.MAX_SAFE_INTEGER}`, {})).toContain('event: snapshot')
    // A reconnect repeats the original URL; the browser's Last-Event-ID is the newer cursor.
    expect(await firstEvent('/api/events?after=1', { 'Last-Event-ID': String(Number.MAX_SAFE_INTEGER) })).toContain('event: snapshot')
  })

  it('refuses a large body from an unpaired device', async () => {
    const { server, pairing, cert } = await harness()
    pairing.begin()
    const response = await call(server.port, '/api/pair', {
      secure: true, ca: cert.ca, hostname: cert.hostname, method: 'POST', body: { code: 'x'.repeat(5000) },
      headers: { Origin: `https://127.0.0.1:${server.port}`, 'Content-Type': 'application/json' }
    })
    expect(response.status).toBe(413)
  })

  it('lets another app open the pages, but not call the API, across sites', async () => {
    const { server, pairing, cert } = await harness()
    await server.startSetup()
    pairing.begin()
    // What a browser sends when a QR scanner or another app hands it a link.
    const opened = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }
    const tls = { secure: true, ca: cert.ca, hostname: cert.hostname }
    expect((await call(server.port, '/pair?code=ABCD2345', { ...tls, headers: opened })).status).toBe(200)
    // The installed app: its service worker re-fetches the navigation.
    expect((await call(server.port, '/', { ...tls, headers: { ...opened, 'Sec-Fetch-Dest': 'empty' } })).status).toBe(200)
    expect((await call(server.setupPort, '/setup', { headers: opened })).status).toBe(200)
    expect((await call(server.port, '/api/status', { ...tls, headers: opened })).status).toBe(403)
    expect((await call(server.port, '/pair', { ...tls, method: 'POST', headers: opened })).status).toBe(403)
    expect((await call(server.port, '/pair', { ...tls, headers: { ...opened, 'Sec-Fetch-Dest': 'iframe' } })).status).toBe(403)
  })

  it('refuses loopback sources when not explicitly allowed for tests', async () => {
    const { server, cert } = await harness(false)
    expect((await call(server.port, '/api/status', { secure: true, ca: cert.ca, hostname: cert.hostname })).status).toBe(403)
  })

  it('tightens Allow all and refuses phone approval of explicit paths', async () => {
    const { server, pairing, cert, sessions, emit } = await harness()
    const { cookie } = paired(pairing)
    const origin = `https://127.0.0.1:${server.port}`
    const opts = { secure: true, ca: cert.ca, hostname: cert.hostname, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' } }
    await sessions.command('desktop', { type: 'patch', sessionId: 'a', patch: { permissionMode: 'allow-all' } })
    expect((await call(server.port, '/api/sessions/command', { ...opts, method: 'POST', body: { type: 'send', sessionId: 'a', input: { text: 'hello' } } })).status).toBe(200)
    expect(sessions.snapshot('desktop').sessions[0].permissionMode).toBe('ask-per-tool')
    emit({ type: 'tool_approval_request', id: 'secret', server: 'fs', tool: 'read', args: {}, explicit: true })
    expect((await call(server.port, '/api/sessions/command', { ...opts, method: 'POST', body: { type: 'answer', sessionId: 'a', kind: 'approval', id: 'secret', decision: 'approve' } })).status).toBe(403)
    expect((await call(server.port, '/api/sessions/command', { ...opts, method: 'POST', body: { type: 'answer', sessionId: 'a', kind: 'approval', id: 'secret', decision: 'deny' } })).status).toBe(200)
  })

  it('does not let a paired phone send or steer a chat locked to Allow all', async () => {
    const { server, pairing, cert, sessions } = await harness()
    const { cookie } = paired(pairing)
    const origin = `https://127.0.0.1:${server.port}`
    const opts = { secure: true, ca: cert.ca, hostname: cert.hostname, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' } }
    const post = (body: object) => call(server.port, '/api/sessions/command', { ...opts, method: 'POST', body })
    sessions.setPermissionModeLock('allow-all', () => {})

    const send = { type: 'send', sessionId: 'a', input: { text: 'hello' } } as const
    expect(json((await post(send)).body)).toMatchObject({ ok: false, message: expect.stringContaining('locked') })
    expect(sessions.snapshot('desktop').sessions[0].busy).toBe(false)
    expect(await sessions.command('desktop', send)).toEqual({ ok: true })
    expect(json((await post({ type: 'influence', sessionId: 'a', item: { id: 'i', text: 'steer', mode: 'step' } })).body))
      .toMatchObject({ ok: false, message: expect.stringContaining('locked') })
    expect(sessions.snapshot('desktop').sessions[0]).toMatchObject({ permissionMode: 'allow-all', queued: [] })
  })

  it('offers models only to a paired phone, and holds messages while one loads', async () => {
    const calls: string[] = []
    let changing = false
    const { server, pairing, cert } = await harness(true, {
      models: {
        get changing() { return changing },
        state: async () => ({ models: [], downloads: [], busy: false }),
        download: async (action, id) => { calls.push(`${action}:${id}`); return { ok: true } },
        start: async (action, id) => { calls.push(`${action}:${id}`); changing = true; return { ok: true } }
      }
    })
    const origin = `https://127.0.0.1:${server.port}`
    const anonymous = { secure: true, ca: cert.ca, hostname: cert.hostname, headers: { Origin: origin, 'Content-Type': 'application/json' } }
    expect((await call(server.port, '/api/models', anonymous)).status).toBe(401)
    expect((await call(server.port, '/api/models/load', { ...anonymous, method: 'POST', body: { id: 'm' } })).status).toBe(401)
    const { cookie } = paired(pairing)
    const opts = { ...anonymous, headers: { ...anonymous.headers, Cookie: cookie } }
    expect((await call(server.port, '/api/models', opts)).status).toBe(200)
    expect((await call(server.port, '/api/models/delete', { ...opts, method: 'POST', body: { id: 'm' } })).status).toBe(404)
    for (const action of ['download', 'pause', 'cancel']) await call(server.port, `/api/models/${action}`, { ...opts, method: 'POST', body: { id: 'm' } })
    await call(server.port, '/api/models/load', { ...opts, method: 'POST', body: { id: 'm' } })
    expect(calls).toEqual(['download:m', 'pause:m', 'cancel:m', 'load:m'])
    const send = await call(server.port, '/api/sessions/command', { ...opts, method: 'POST', body: { type: 'send', sessionId: 'a', input: { text: 'hello' } } })
    expect(send.status).toBe(403)
    expect(send.body).toContain('still loading')
  })

  it('exposes only the phone-safe Pitcher, undo and voice actions', async () => {
    const calls: string[] = []
    const { server, pairing, cert } = await harness(true, {
      pitchers: () => ({ pitchers: [], runningIds: [] }),
      runPitcher: async (id) => { calls.push(`run:${id}`); return { ok: true } },
      cancelPitcher: (id) => { calls.push(`stop:${id}`) },
      undo: async (token) => { calls.push(`undo:${token}`) },
      transcribe: async () => 'spoken text'
    })
    const { cookie } = paired(pairing)
    const origin = `https://127.0.0.1:${server.port}`
    const opts = { secure: true, ca: cert.ca, hostname: cert.hostname, headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' } }
    expect((await call(server.port, '/api/pitchers', opts)).status).toBe(200)
    await call(server.port, '/api/pitchers/p/run', { ...opts, method: 'POST', body: {} })
    await call(server.port, '/api/pitchers/p/stop', { ...opts, method: 'POST', body: {} })
    await call(server.port, '/api/undo', { ...opts, method: 'POST', body: { token: 't' } })
    const voice = await call(server.port, '/api/transcribe', { ...opts, method: 'POST', body: { audio: 'YQ==', mime: 'audio/wav' } })
    expect(json(voice.body).text).toBe('spoken text')
    expect(calls).toEqual(['run:p', 'stop:p', 'undo:t'])
  })
})
