import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContextBreakdown } from '../src/shared/types'
import { SessionService } from '../src/main/sessions/service'
import { RemoteController } from '../src/main/remote/controller'
import { RemoteFiles } from '../src/main/remote/store'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'lemonade-remote-controller-'))
  dirs.push(dir)
  const files = new RemoteFiles(dir)
  const sessions = new SessionService({
    history: { list: () => [], read: () => null, write: () => [], delete: () => [], rename: () => [], clear: () => [] },
    model: () => 'test', roots: () => [], recipes: () => [], suggestTitle: async () => '', compact: async () => null,
    breakdown: async () => ({ usedTokens: 0 } as ContextBreakdown), run: async () => {}, influence: () => true,
    cancel: () => true, permission: () => {}, answer: () => true, log: () => {}
  })
  const wake: boolean[] = []
  const starts: string[] = []
  const iface = { name: 'wlan', address: '192.168.1.10', netmask: '255.255.255.0' }
  const options = {
    files, sessions, staticDir: dir, wake: (value: boolean) => { wake.push(value) }, log: () => {}, changed: () => {},
    protection: { encrypt: (v: string) => Buffer.from(v).toString('base64'), decrypt: (v: string) => Buffer.from(v, 'base64').toString() },
    network: { choose: (address?: string) => !address || address === iface.address ? iface : undefined, list: () => [iface], gateway: async () => ({ address: '192.168.1.1', mac: 'aa:bb' }) },
    ports: { https: 8443, setup: 18443 },
    server: () => ({ start: async () => { starts.push('start') }, stop: async () => { starts.push('stop') }, startSetup: async () => {}, stopSetup: async () => {}, revoke: () => {} }),
    mdns: () => ({ start: async () => {}, stop: async () => {} })
  }
  return { files, wake, starts, options }
}

describe('phone access lifecycle', () => {
  it('keeps the computer awake by default and resumes after restart', async () => {
    const h = harness()
    const first = new RemoteController(h.options)
    expect(first.snapshot().keepAwake).toBe(true)
    await first.command({ type: 'enable', enabled: true })
    expect(first.snapshot().running).toBe(true)
    expect(h.wake.at(-1)).toBe(true)
    expect(h.files.settings().enabled).toBe(true)
    await first.stop()
    const second = new RemoteController(h.options)
    await second.restore()
    expect(second.snapshot().running).toBe(true)
    expect(h.starts.filter((s) => s === 'start')).toHaveLength(2)
    await second.command({ type: 'enable', enabled: false })
    expect(h.wake.at(-1)).toBe(false)
    expect(h.files.settings().enabled).toBe(false)
  })

  it('waits for confirmation when relaunched on another network that gives the same address', async () => {
    const h = harness()
    const first = new RemoteController(h.options)
    await first.command({ type: 'enable', enabled: true })
    await first.stop()
    const elsewhere = { ...h.options.network, gateway: async () => ({ address: '192.168.1.1', mac: 'cc:dd' }) }
    const second = new RemoteController({ ...h.options, network: elsewhere })
    await second.restore()
    expect(second.snapshot()).toMatchObject({ running: false, networkPaused: true })
    expect(h.starts.filter((s) => s === 'start')).toHaveLength(1)
    await second.command({ type: 'resume-network' })
    expect(second.snapshot()).toMatchObject({ running: true, networkPaused: false })
    await second.stop()
    const third = new RemoteController({ ...h.options, network: elsewhere })
    await third.restore()
    expect(third.snapshot().running).toBe(true)
    await third.stop()
  })

  it('stays off when turned off while it is still starting', async () => {
    const h = harness()
    const controller = new RemoteController(h.options)
    await Promise.all([
      controller.command({ type: 'enable', enabled: true }),
      controller.command({ type: 'enable', enabled: false })
    ])
    expect(controller.snapshot()).toMatchObject({ enabled: false, running: false })
    expect(h.starts.at(-1)).not.toBe('start')
    await controller.stop()
  })

  it('pairs through the IP address, which every phone can resolve', async () => {
    const h = harness()
    const controller = new RemoteController(h.options)
    await controller.command({ type: 'enable', enabled: true })
    const state = await controller.command({ type: 'pair' })
    expect(state.pairing?.pairUrl).toBe(`https://192.168.1.10:8443/pair?code=${state.pairing?.code}`)
    await controller.stop()
  })

  it('persists an explicit keep-awake opt-out', async () => {
    const h = harness()
    const controller = new RemoteController(h.options)
    await controller.command({ type: 'keep-awake', enabled: false })
    await controller.command({ type: 'enable', enabled: true })
    expect(h.wake.at(-1)).toBe(false)
    expect(h.files.settings().keepAwake).toBe(false)
    await controller.stop()
  })
})
