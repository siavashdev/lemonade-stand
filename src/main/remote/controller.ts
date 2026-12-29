import { hostname } from 'node:os'
import QRCode from 'qrcode'
import type { RemoteCommand, RemotePairing, RemoteState } from '@shared/remote'
import type { ForceStopResult, Recipe } from '@shared/types'
import type { RemotePitchers, RemoteStatus } from '@shared/remote'
import type { SessionService } from '../sessions/service'
import { CertificateManager, type KeyProtection } from './certificates'
import { LocalNameResponder } from './mdns'
import { chooseInterface, gatewayFingerprint, lanInterfaces, type Gateway, type LanInterface } from './network'
import { PairingManager } from './pairing'
import { RemoteServer, type RemoteServerOptions } from './server'
import { RemoteFiles, type RemoteSettings } from './store'

const PORT = 8443
const SETUP_PORT = 18443
const NETWORK_CHANGED = 'The network changed. Confirm it before allowing phone access.'

/** Compared by router hardware address, since home networks often share IP addresses. */
function otherNetwork(saved: Gateway, current: Gateway): boolean {
  if (saved.mac) return current.mac !== saved.mac
  return !!saved.address && current.address !== saved.address
}

interface Options {
  files: RemoteFiles
  protection: KeyProtection
  sessions: SessionService
  staticDir: string
  wake: (enabled: boolean) => void
  log: (error: unknown) => void
  changed: (state: RemoteState) => void
  status?: () => Promise<RemoteStatus>
  recipes?: () => Pick<Recipe, 'id' | 'name' | 'description'>[]
  forceStop?: () => Promise<ForceStopResult>
  pitchers?: () => RemotePitchers
  runPitcher?: (id: string) => Promise<{ ok: boolean; error?: string }>
  cancelPitcher?: (id: string) => void
  undo?: (token: string) => Promise<void>
  transcribe?: (audio: string, mime: string, signal: AbortSignal) => Promise<string>
  models?: RemoteServerOptions['models']
  network?: { choose: typeof chooseInterface; list: typeof lanInterfaces; gateway: typeof gatewayFingerprint }
  ports?: { https: number; setup: number }
  server?: (options: RemoteServerOptions) => Pick<RemoteServer, 'start' | 'stop' | 'startSetup' | 'stopSetup' | 'revoke'>
  mdns?: (hostname: string, address: string, log: (error: unknown) => void) => Pick<LocalNameResponder, 'start' | 'stop'>
}

export class RemoteController {
  private settings: RemoteSettings = { enabled: false, keepAwake: true }
  private pairing: PairingManager | undefined
  private certificates: CertificateManager
  private server: Pick<RemoteServer, 'start' | 'stop' | 'startSetup' | 'stopSetup' | 'revoke'> | undefined
  private mdns: Pick<LocalNameResponder, 'start' | 'stop'> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private pairTimer: ReturnType<typeof setTimeout> | undefined
  private iface: LanInterface | undefined
  private gateway: Gateway = {}
  private state: RemoteState = { enabled: false, running: false, keepAwake: true, port: PORT, setupPort: SETUP_PORT, devices: [] }
  private qr: { setupUrl: string; pairUrl: string; setupQr: string; pairQr: string } | undefined
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: Options) {
    this.certificates = new CertificateManager(options.files.certificates(), options.protection, hostname())
    this.state.port = options.ports?.https ?? PORT
    this.state.setupPort = options.ports?.setup ?? SETUP_PORT
    try {
      this.settings = options.files.settings()
      this.pairing = new PairingManager(options.files.devices())
      this.state = { ...this.state, enabled: this.settings.enabled, keepAwake: this.settings.keepAwake, address: this.settings.address }
    } catch (error) {
      this.options.log(error)
      this.state.error = String(error)
    }
  }

  get enabled(): boolean { return this.state.enabled }
  get running(): boolean { return this.state.running }

  snapshot(): RemoteState {
    return {
      ...this.state,
      devices: this.pairing?.list() ?? [],
      interfaces: (this.options.network?.list ?? lanInterfaces)().map(({ name, address }) => ({ name, address }))
    }
  }

  async restore(): Promise<void> {
    await this.serialize(async () => {
      if (this.settings.enabled) await this.enable(true)
    })
  }

  command(command: RemoteCommand): Promise<RemoteState> {
    return this.serialize(() => this.execute(command))
  }

  /** Starting takes several steps, so another change must not land in the middle. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.catch(() => {})
    return next
  }

  private async execute(command: RemoteCommand): Promise<RemoteState> {
    this.state.error = undefined
    try {
      switch (command.type) {
      case 'enable': await this.enable(command.enabled, { trustNetwork: true }); break
      case 'keep-awake':
        this.settings.keepAwake = command.enabled
        this.state.keepAwake = command.enabled
        this.options.files.saveSettings(this.settings)
        this.options.wake(this.state.enabled && command.enabled)
        break
      case 'address':
        if (!(this.options.network?.choose ?? chooseInterface)(command.address)) throw new Error('That network address is no longer available.')
        this.settings.address = command.address
        this.state.address = command.address
        this.options.files.saveSettings(this.settings)
        if (this.state.enabled) await this.enable(true, { trustNetwork: true })
        break
      case 'pair': await this.beginPairing(); break
      case 'approve':
        if (!this.pairing?.approve()) throw new Error('The phone has not requested pairing yet.')
        await this.server?.stopSetup()
        break
      case 'cancel-pair':
        this.pairing?.cancel()
        await this.server?.stopSetup()
        this.qr = undefined
        if (this.pairTimer) clearTimeout(this.pairTimer)
        break
      case 'revoke':
        if (!this.pairing?.revoke(command.id)) throw new Error('That phone is no longer paired.')
        this.server?.revoke(command.id)
        break
      case 'resume-network': await this.enable(true, { anyInterface: true, trustNetwork: true }); break
      case 'reset-certificate':
        await this.stopServer()
        this.options.files.resetCertificate()
        this.pairing = new PairingManager(this.options.files.devices())
        this.certificates = new CertificateManager(this.options.files.certificates(), this.options.protection, hostname())
        this.state.fingerprint = undefined
        this.state.hostname = undefined
        if (this.settings.enabled) await this.enable(true)
        break
      }
    } catch (error) {
      this.options.log(error)
      this.state.error = String(error)
    }
    this.emit()
    return this.snapshot()
  }

  async stop(): Promise<void> {
    await this.serialize(async () => {
      if (this.timer) clearInterval(this.timer)
      this.timer = undefined
      await this.stopServer()
      this.options.wake(false)
    })
  }

  /** `trustNetwork` is set when the user asked for access here and now; otherwise
   * (a relaunch) the router must be the one they allowed before. */
  private async enable(enabled: boolean, { anyInterface = false, trustNetwork = false } = {}): Promise<void> {
    this.settings.enabled = enabled
    this.state.enabled = enabled
    this.state.error = undefined
    try { this.options.files.saveSettings(this.settings) } catch (error) {
      this.options.log(error)
      this.state.error = String(error)
      this.emit()
      return
    }
    if (!enabled) {
      this.pairing?.cancel()
      await this.stopServer()
      this.state.networkPaused = false
      this.options.files.saveSettings(this.settings)
      this.options.wake(false)
      this.emit()
      return
    }
    try {
      const choose = this.options.network?.choose ?? chooseInterface
      const list = this.options.network?.list ?? lanInterfaces
      const iface = choose(this.settings.address) ?? (anyInterface ? choose() : undefined)
      if (!iface) {
        if (this.settings.address && list().length) {
          this.state.networkPaused = true
          throw new Error(NETWORK_CHANGED)
        }
        throw new Error('No private IPv4 network is available. Join your home Wi-Fi or choose a network.')
      }
      if (this.server && this.iface?.address === iface.address && this.state.running) return
      await this.stopServer()
      let gateway: Gateway | undefined
      try {
        gateway = await (this.options.network?.gateway ?? gatewayFingerprint)()
      } catch (error) {
        this.options.log(error)
      }
      if (!trustNetwork && this.settings.gateway && otherNetwork(this.settings.gateway, gateway ?? {})) {
        this.state.networkPaused = true
        this.state.error = NETWORK_CHANGED
        this.emit()
        return
      }
      this.iface = iface
      this.gateway = gateway ?? {}
      this.settings.address = iface.address
      this.settings.gateway = gateway ?? this.settings.gateway
      this.options.files.saveSettings(this.settings)
      const authority = await this.certificates.initialize()
      const leaf = await this.certificates.leaf(iface.address)
      this.state.hostname = authority.hostname
      this.state.fingerprint = authority.fingerprint
      this.state.address = iface.address
      this.state.warning = [authority.warning, gateway ? undefined : 'Could not read the gateway; phone access will still pause when the address changes.']
        .filter(Boolean).join(' ') || undefined
      this.pairing ??= new PairingManager(this.options.files.devices())
      const serverOptions: RemoteServerOptions = {
        address: iface.address, port: this.options.ports?.https ?? PORT, setupPort: this.options.ports?.setup ?? SETUP_PORT, certificate: leaf, staticDir: this.options.staticDir,
        pairing: this.pairing, sessions: this.options.sessions, iface, log: this.options.log,
        onPairingChange: () => this.emit(), status: this.options.status, recipes: this.options.recipes, forceStop: this.options.forceStop,
        pitchers: this.options.pitchers, runPitcher: this.options.runPitcher, cancelPitcher: this.options.cancelPitcher,
        undo: this.options.undo, transcribe: this.options.transcribe, models: this.options.models
      }
      this.server = this.options.server?.(serverOptions) ?? new RemoteServer(serverOptions)
      await this.server.start()
      this.state.running = true
      this.state.networkPaused = false
      this.options.wake(this.settings.keepAwake)
      // The .local name is a convenience only; pairing uses the IP address.
      this.mdns = this.options.mdns?.(authority.hostname, iface.address, this.options.log) ?? new LocalNameResponder(authority.hostname, iface.address, this.options.log)
      try { await this.mdns.start() } catch (error) {
        this.options.log(error)
        await this.mdns.stop().catch(this.options.log)
        this.mdns = undefined
      }
      this.timer ??= setInterval(() => void this.serialize(() => this.checkNetwork()).catch(this.options.log), 30_000)
    } catch (error) {
      this.options.log(error)
      this.state.error = String(error)
      this.state.running = false
      this.state.networkPaused = !!this.settings.address && !(this.options.network?.choose ?? chooseInterface)(this.settings.address)
      await this.stopServer().catch(this.options.log)
    }
    this.emit()
  }

  private async beginPairing(): Promise<void> {
    if (!this.server || !this.pairing || !this.iface) throw new Error('Turn on Phone access first.')
    const p = this.pairing.begin()
    try { await this.server.startSetup() } catch (error) {
      this.pairing.cancel()
      throw error
    }
    const setupUrl = `http://${this.iface.address}:${this.options.ports?.setup ?? SETUP_PORT}/setup`
    // The IP address, not the .local name: many phones cannot resolve that.
    const pairUrl = `https://${this.iface.address}:${this.options.ports?.https ?? PORT}/pair?code=${p.code}`
    try {
      // Cameras need the spec's 4-module white border, especially on a dark theme.
      const qr = { margin: 4, width: 384 }
      this.qr = { setupUrl, pairUrl, setupQr: await QRCode.toDataURL(setupUrl, qr), pairQr: await QRCode.toDataURL(pairUrl, qr) }
    } catch (error) {
      this.pairing.cancel()
      await this.server.stopSetup().catch(this.options.log)
      throw error
    }
    if (this.pairTimer) clearTimeout(this.pairTimer)
    this.pairTimer = setTimeout(() => {
      this.qr = undefined
      void this.server?.stopSetup().catch(this.options.log)
      this.emit()
    }, Math.max(0, p.expiresAt - Date.now()))
  }

  private async checkNetwork(): Promise<void> {
    if (!this.state.enabled || !this.iface) return
    const current = (this.options.network?.choose ?? chooseInterface)(this.iface.address)
    let changed = !current
    if (current && (this.gateway.mac || this.gateway.address)) {
      try {
        const gateway = await (this.options.network?.gateway ?? gatewayFingerprint)()
        if (this.gateway.mac && gateway.mac) changed = gateway.mac !== this.gateway.mac
        else if (this.gateway.address && gateway.address) changed = gateway.address !== this.gateway.address
      } catch (error) { this.options.log(error) }
    }
    if (changed) {
      this.state.networkPaused = true
      this.state.error = 'The network changed. Confirm it before allowing phone access again.'
      await this.stopServer()
      this.emit()
    }
  }

  private async stopServer(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.pairTimer) clearTimeout(this.pairTimer)
    this.pairTimer = undefined
    await this.server?.stop()
    await this.mdns?.stop()
    this.server = undefined
    this.mdns = undefined
    this.state.running = false
    this.qr = undefined
  }

  private emit(): void {
    const p = this.pairing?.current()
    const pairing: RemotePairing | undefined = p && this.qr ? { ...p, ...this.qr } : undefined
    this.state = { ...this.state, pairing, devices: this.pairing?.list() ?? [] }
    this.options.changed(this.snapshot())
  }
}
