import { describe, expect, it } from 'vitest'
import { linuxGateway, normalizeAddress, sameSubnet } from '../src/main/remote/network'

describe('LAN address selection', () => {
  it('normalizes IPv4-mapped addresses and compares the selected subnet', () => {
    expect(normalizeAddress('::ffff:192.168.1.20')).toBe('192.168.1.20')
    expect(sameSubnet('192.168.1.20', { name: 'wlan', address: '192.168.1.10', netmask: '255.255.255.0' })).toBe(true)
    expect(sameSubnet('192.168.2.20', { name: 'wlan', address: '192.168.1.10', netmask: '255.255.255.0' })).toBe(false)
  })

  it('reads the Linux default gateway and its cached MAC', () => {
    const routes = 'Iface Destination Gateway Flags RefCnt Use Metric Mask\nwlan0 00000000 0101A8C0 0003 0 0 100 00000000'
    const arp = 'IP address HW type Flags HW address Mask Device\n192.168.1.1 0x1 0x2 aa:bb:cc:dd:ee:ff * wlan0'
    expect(linuxGateway(routes, arp)).toEqual({ address: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff' })
  })
})
