import { describe, expect, it } from 'vitest'
import { PairingManager, type DeviceRecord } from '../src/main/remote/pairing'

function harness() {
  let now = 1_000_000
  let records: DeviceRecord[] = []
  const manager = new PairingManager({ read: () => records, write: (value) => { records = value } }, () => now)
  return { manager, records: () => records, advance: (ms: number) => { now += ms } }
}

describe('phone pairing', () => {
  it('requires a matching code, source and desktop approval', () => {
    const { manager, records } = harness()
    const p = manager.begin()
    expect(manager.request('wrong', '192.168.1.2')).toBeNull()
    expect(manager.approve()).toBe(false)
    const request = manager.request(p.code.toLowerCase(), '192.168.1.2', 'My phone')!
    expect(request.confirmation).toBe(p.confirmation)
    expect(manager.request(p.code, '192.168.1.3')).toBeNull()
    expect(manager.status(p.code, 'wrong', '192.168.1.2')).toBeNull()
    expect(manager.status(p.code, request.requestId, '192.168.1.2')).toEqual({ status: 'pending' })
    expect(manager.approve()).toBe(true)
    const approved = manager.status(p.code, request.requestId, '192.168.1.2')!
    expect(approved.status).toBe('approved')
    expect(approved.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(manager.authenticate(approved.token)?.name).toBe('My phone')
    expect(JSON.stringify(records())).not.toContain(approved.token)
    expect(manager.list()).toEqual([expect.objectContaining({ name: 'My phone' })])
    expect(manager.list()[0]).not.toHaveProperty('tokenHash')
  })

  it('expires codes, limits attempts, and revokes devices', () => {
    const { manager, advance } = harness()
    const p = manager.begin()
    for (let i = 0; i < 8; i++) manager.request('wrong', '192.168.1.2')
    expect(manager.request(p.code, '192.168.1.2')).toBeNull()
    advance(120_001)
    expect(manager.current()).toBeNull()
    const next = manager.begin()
    const request = manager.request(next.code, '192.168.1.3')!
    manager.approve()
    const token = manager.status(next.code, request.requestId, '192.168.1.3')!.token!
    const id = manager.authenticate(token)!.id
    expect(manager.revoke(id)).toBe(true)
    expect(manager.authenticate(token)).toBeNull()
  })
})
