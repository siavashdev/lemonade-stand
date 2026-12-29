import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isJsonObject, readSavedJson, writeSavedJson } from '../json-file'
import type { AuthorityRecord, CertificateStore } from './certificates'
import type { Gateway } from './network'
import type { DeviceRecord, DeviceStore } from './pairing'

export interface RemoteSettings {
  enabled: boolean
  keepAwake: boolean
  address?: string
  /** The router of the network the user last allowed. */
  gateway?: Gateway
}

export class RemoteFiles {
  constructor(private readonly dir: string) {}

  read<T>(name: string, valid: (value: unknown) => value is T): T | null {
    const path = join(this.dir, name)
    const saved = readSavedJson(path, valid)
    if (saved.status === 'missing') return null
    if (saved.status === 'unreadable') throw new Error(`Cannot read phone access settings (${saved.reason}). Repair or move ${path}.`)
    if (saved.status === 'recovered') console.warn(`[remote] recovered ${path} from backup (${saved.reason})`)
    return saved.value
  }

  write(name: string, value: object, valid?: (value: unknown) => boolean): void {
    const path = join(this.dir, name)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const previous = readSavedJson(path, (value): value is Record<string, unknown> => isJsonObject(value) && (!valid || valid(value)))
    writeSavedJson(path, value, previous)
  }

  settings(): RemoteSettings {
    return this.read('settings.json', (value): value is RemoteSettings =>
      isJsonObject(value) && typeof value.enabled === 'boolean' && typeof value.keepAwake === 'boolean' &&
      (value.address === undefined || typeof value.address === 'string') &&
      (value.gateway === undefined || isJsonObject(value.gateway))) ?? { enabled: false, keepAwake: true }
  }

  saveSettings(settings: RemoteSettings): void {
    this.write('settings.json', settings, (value): value is RemoteSettings =>
      isJsonObject(value) && typeof value.enabled === 'boolean' && typeof value.keepAwake === 'boolean')
  }

  resetCertificate(): void {
    for (const name of ['authority.json', 'devices.json']) {
      rmSync(join(this.dir, name), { force: true })
      rmSync(join(this.dir, `${name}.bak`), { force: true })
    }
  }

  certificates(): CertificateStore {
    const valid = (value: unknown): value is AuthorityRecord =>
      isJsonObject(value) && typeof value.hostname === 'string' && typeof value.certificate === 'string' && typeof value.key === 'string'
    return {
      read: () => this.read('authority.json', valid),
      write: (value) => this.write('authority.json', value, valid)
    }
  }

  devices(): DeviceStore {
    const valid = (value: unknown): value is { devices: DeviceRecord[] } =>
      isJsonObject(value) && Array.isArray(value.devices) && value.devices.every((d) =>
        isJsonObject(d) && typeof d.id === 'string' && typeof d.name === 'string' &&
        typeof d.tokenHash === 'string' && typeof d.createdAt === 'number' && typeof d.lastSeen === 'number')
    return {
      read: () => this.read('devices.json', valid)?.devices ?? [],
      write: (devices) => this.write('devices.json', { devices }, valid)
    }
  }
}
