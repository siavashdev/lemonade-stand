import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'

const DAY = 86_400_000
const PAIR_TTL = 2 * 60_000
const DEVICE_TTL = 30 * DAY
const MAX_ATTEMPTS = 8

export interface DeviceRecord {
  id: string
  name: string
  tokenHash: string
  createdAt: number
  lastSeen: number
}

export interface DeviceStore {
  read(): DeviceRecord[]
  write(devices: DeviceRecord[]): void
}

export interface Pairing {
  code: string
  confirmation: string
  expiresAt: number
  requested: boolean
  approved: boolean
}

interface Pending {
  code: string
  confirmation: string
  expiresAt: number
  request?: { id: string; source: string; name: string }
  approved?: { token: string; device: DeviceRecord }
}

export class PairingManager {
  private pending: Pending | undefined
  private readonly attempts = new Map<string, { count: number; at: number }>()
  private totalAttempts = 0
  private readonly devices = new Map<string, DeviceRecord>()

  constructor(private readonly store: DeviceStore, private readonly now = () => Date.now()) {
    for (const device of store.read()) if (device.lastSeen + DEVICE_TTL > now()) this.devices.set(device.id, device)
  }

  begin(): Pairing {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    const code = Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join('')
    this.pending = { code, confirmation: String(randomInt(100000, 1000000)), expiresAt: this.now() + PAIR_TTL }
    this.totalAttempts = 0
    return this.current()!
  }

  current(): Pairing | null {
    if (!this.pending) return null
    if (this.pending.expiresAt <= this.now()) {
      this.pending = undefined
      return null
    }
    return {
      code: this.pending.code, confirmation: this.pending.confirmation, expiresAt: this.pending.expiresAt,
      requested: !!this.pending.request, approved: !!this.pending.approved
    }
  }

  cancel(): void {
    this.pending = undefined
  }

  request(code: string, source: string, name?: string): { requestId: string; confirmation: string } | null {
    if (!this.pending || this.pending.expiresAt <= this.now()) return null
    const attempts = this.attempts.get(source)
    if (this.totalAttempts >= MAX_ATTEMPTS * 2 || (attempts && this.now() - attempts.at < PAIR_TTL && attempts.count >= MAX_ATTEMPTS)) return null
    if (!sameCode(code, this.pending.code)) {
      this.totalAttempts++
      this.attempts.set(source, { count: attempts && this.now() - attempts.at < PAIR_TTL ? attempts.count + 1 : 1, at: this.now() })
      return null
    }
    if (this.pending.request && this.pending.request.source !== source) return null
    if (!this.pending.request) {
      this.pending.request = {
        id: randomBytes(24).toString('base64url'), source,
        name: name?.trim().slice(0, 60) || `Phone ${this.devices.size + 1}`
      }
    }
    return { requestId: this.pending.request.id, confirmation: this.pending.confirmation }
  }

  approve(): boolean {
    const p = this.pending
    if (!p?.request || p.expiresAt <= this.now() || p.approved) return false
    const token = randomBytes(32).toString('base64url')
    const device: DeviceRecord = {
      id: randomUUID(), name: p.request.name, tokenHash: hash(token), createdAt: this.now(), lastSeen: this.now()
    }
    this.devices.set(device.id, device)
    this.store.write([...this.devices.values()])
    p.approved = { token, device }
    return true
  }

  status(code: string, requestId: string, source: string): { status: 'pending' | 'approved'; token?: string } | null {
    const p = this.pending
    if (!p || p.expiresAt <= this.now() || !sameCode(code, p.code) || !p.request ||
      p.request.id !== requestId || p.request.source !== source) return null
    return p.approved ? { status: 'approved', token: p.approved.token } : { status: 'pending' }
  }

  finish(code: string): void {
    if (this.pending && sameCode(code, this.pending.code)) this.pending = undefined
  }

  authenticate(token: string | undefined): DeviceRecord | null {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
    const digest = hash(token)
    for (const device of this.devices.values()) {
      if (device.tokenHash.length !== digest.length || !timingSafeEqual(Buffer.from(device.tokenHash), Buffer.from(digest))) continue
      if (device.lastSeen + DEVICE_TTL <= this.now()) {
        this.devices.delete(device.id)
        this.store.write([...this.devices.values()])
        return null
      }
      if (this.now() - device.lastSeen > 60_000) {
        device.lastSeen = this.now()
        this.store.write([...this.devices.values()])
      }
      return device
    }
    return null
  }

  list(): Omit<DeviceRecord, 'tokenHash'>[] {
    return [...this.devices.values()].filter((d) => d.lastSeen + DEVICE_TTL > this.now())
      .map(({ tokenHash: _tokenHash, ...d }) => d)
  }

  revoke(id: string): boolean {
    if (!this.devices.delete(id)) return false
    this.store.write([...this.devices.values()])
    return true
  }
}

function sameCode(value: string, expected: string): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.toUpperCase().replace(/[^A-Z0-9]/g, '')
  const a = Buffer.from(normalized)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}
