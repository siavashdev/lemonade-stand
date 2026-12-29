import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, devices } from 'playwright'
import type { AgentEvent, ChatMessage, ContextBreakdown, StoredSession, TurnOptions } from '../src/shared/types'
import { SessionService } from '../src/main/sessions/service'
import { CertificateManager, type AuthorityRecord } from '../src/main/remote/certificates'
import { PairingManager, type DeviceRecord } from '../src/main/remote/pairing'
import { RemoteServer } from '../src/main/remote/server'

const enabled = process.env.RUN_PHONE_E2E === '1'
const chrome = process.env.CHROME_BIN ?? (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined)
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

describe.skipIf(!enabled)('phone web app (optional browser)', () => {
  it('pairs, starts a chat, streams work and answers an approval', async () => {
    if (!chrome) throw new Error('Set CHROME_BIN to a Chrome executable.')
    const staticDir = resolve('out/phone')
    if (!existsSync(join(staticDir, 'index.html'))) throw new Error('Run npm run build:phone first.')
    const dir = mkdtempSync(join(tmpdir(), 'lemonade-phone-ui-'))
    let authority: AuthorityRecord | null = null
    const manager = new CertificateManager({ read: () => authority, write: (v) => { authority = v } }, {
      encrypt: (v) => Buffer.from(v).toString('base64'), decrypt: (v) => Buffer.from(v, 'base64').toString()
    }, 'test')
    const cert = await manager.leaf('127.0.0.1')
    let devicesList: DeviceRecord[] = []
    const pairing = new PairingManager({ read: () => devicesList, write: (v) => { devicesList = v } })
    const stored = new Map<string, StoredSession>()
    let emit: ((e: AgentEvent) => void) | undefined
    let decision: unknown
    const history = {
      list: () => [...stored.values()],
      read: (id: string) => stored.get(id) ?? null,
      write: (s: StoredSession) => { stored.set(s.id, s); return history.list() },
      delete: (id: string) => { stored.delete(id); return history.list() },
      rename: (id: string, title: string) => { const s = stored.get(id); if (s) stored.set(id, { ...s, title }); return history.list() },
      clear: () => { stored.clear(); return [] }
    }
    const createSessions = () => new SessionService({
      history, model: () => 'test', roots: () => [], recipes: () => [], suggestTitle: async () => '',
      compact: async () => null, breakdown: async () => ({ usedTokens: 0 } as ContextBreakdown),
      run: async (_id: string, _messages: ChatMessage[], _options: TurnOptions, callback) => { emit = callback },
      influence: () => true, cancel: () => true, permission: () => {},
      answer: (command) => { decision = command.decision; return true }, log: () => {}
    })
    const sessions = createSessions()
    sessions.connect('desktop', 'a')
    const createServer = (service: SessionService, port: number) => new RemoteServer({ address: '127.0.0.1', port, setupPort: 0, certificate: cert, staticDir, pairing, sessions: service, allowLoopback: true, log: () => {}, status: async () => ({ paired: true, online: true, model: 'test' }) })
    let server = createServer(sessions, 0)
    await server.start()
    const port = server.port
    const p = pairing.begin()
    const request = pairing.request(p.code, '127.0.0.1', 'Phone')!
    pairing.approve()
    const token = pairing.status(p.code, request.requestId, '127.0.0.1')!.token!
    // Chrome only registers a service worker when it accepts the certificate.
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--ignore-certificate-errors'] })
    cleanups.push(async () => { await browser.close(); await server.stop(); rmSync(dir, { recursive: true, force: true }) })
    const context = await browser.newContext({ ...devices['iPhone 13'], ignoreHTTPSErrors: true })
    await context.addCookies([{ name: '__Host-lemonade', value: token, url: `https://127.0.0.1:${server.port}`, secure: true, httpOnly: true, sameSite: 'Strict' }])
    const page = await context.newPage()
    // Arrive the way a scanned link does: from somewhere else.
    await page.route('https://elsewhere.test/', (route) => route.fulfill({ contentType: 'text/html', body: `<a href="https://127.0.0.1:${server.port}/">open</a>` }))
    await page.goto('https://elsewhere.test/')
    await page.getByRole('link', { name: 'open' }).click()
    await page.getByRole('button', { name: 'New', exact: true }).waitFor()
    // Opening the installed app: the same, but the service worker fetches the page.
    await page.evaluate(() => navigator.serviceWorker.ready)
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await page.goto('https://elsewhere.test/')
    await page.getByRole('link', { name: 'open' }).click()
    // The app opens on a new chat.
    await page.getByRole('heading', { name: 'What can I do for you?' }).waitFor()
    await page.locator('textarea').fill('phone task')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Working', { exact: false }).waitFor()
    emit?.({ type: 'tool_approval_request', id: 'approval', server: 'fs', tool: 'write', args: {} })
    await page.getByRole('button', { name: 'Always in this chat', exact: true }).click()
    await expect.poll(() => decision).toBe('always')
    emit?.({ type: 'assistant_text', text: 'phone final' })
    emit?.({ type: 'done', reason: 'final' })
    await page.getByText('phone final', { exact: true }).waitFor()
    expect([...stored.values()].some((s) => s.entries.some((e) => e.kind === 'assistant' && e.text === 'phone final'))).toBe(true)

    // A message that cannot be sent stays in the composer.
    await page.route('**/api/sessions/command', (route) => route.abort())
    await page.locator('textarea').fill('keep me')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByRole('alert').waitFor()
    expect(await page.locator('textarea').inputValue()).toBe('keep me')
    await page.unroute('**/api/sessions/command')

    // The computer's app restarts: the open page must pick up the new run.
    await server.stop()
    const restarted = createSessions()
    restarted.connect('desktop', 'z')
    server = createServer(restarted, port)
    await server.start()
    await restarted.command('desktop', { type: 'send', sessionId: 'z', input: { text: 'after restart' } })
    await page.getByText('after restart', { exact: true }).waitFor()

    // The theme follows the phone until one is chosen, and the choice is remembered.
    const themed = (theme: string) => page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme)
    await page.emulateMedia({ colorScheme: 'dark' })
    await themed('dark')
    await page.getByRole('button', { name: 'Switch to light theme' }).click()
    await page.reload()
    await themed('light')

    const [device] = pairing.list()
    pairing.revoke(device.id)
    server.revoke(device.id)
    await page.getByRole('heading', { name: 'Pair this phone' }).waitFor()
  })
})
