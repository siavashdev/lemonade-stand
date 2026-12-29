import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { isIP } from 'node:net'
import { promisify } from 'node:util'
import { isPrivateIPv4 } from './certificates'

const exec = promisify(execFile)

export interface LanInterface {
  name: string
  address: string
  netmask: string
}

export function lanInterfaces(): LanInterface[] {
  const list: LanInterface[] = []
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || !isPrivateIPv4(entry.address) || /^(docker|br-|veth|virbr|vmnet|utun|tun|tap|tailscale|wg)/i.test(name)) continue
      list.push({ name, address: entry.address, netmask: entry.netmask })
    }
  }
  return list.sort((a, b) => Number(preferred(b.name)) - Number(preferred(a.name)))
}

function preferred(name: string): boolean {
  return /^(en|eth|wlan|wi-fi|ethernet)/i.test(name)
}

export function chooseInterface(address?: string): LanInterface | undefined {
  const list = lanInterfaces()
  return address ? list.find((i) => i.address === address) : list[0]
}

export function normalizeAddress(address: string | undefined): string {
  if (!address) return ''
  return address.startsWith('::ffff:') ? address.slice(7) : address === '::1' ? '127.0.0.1' : address
}

export function sameSubnet(source: string, iface: LanInterface): boolean {
  if (isIP(source) !== 4 || isIP(iface.address) !== 4 || isIP(iface.netmask) !== 4) return false
  const a = source.split('.').map(Number)
  const b = iface.address.split('.').map(Number)
  const mask = iface.netmask.split('.').map(Number)
  return a.every((part, index) => (part & mask[index]) === (b[index] & mask[index]))
}

export interface Gateway {
  address?: string
  mac?: string
}

export function linuxGateway(routes: string, arp: string): Gateway {
  const route = routes.split('\n').map((line) => line.trim().split(/\s+/))
    .find((parts) => parts[1] === '00000000' && parts[3] === '0003')
  if (!route) return {}
  const address = route[2].match(/../g)?.reverse().map((part) => parseInt(part, 16)).join('.')
  if (!address) return {}
  const row = arp.split('\n').map((line) => line.trim().split(/\s+/)).find((parts) => parts[0] === address)
  return { address, ...(row?.[3] && row[3] !== '00:00:00:00:00:00' ? { mac: row[3] } : {}) }
}

export async function gatewayFingerprint(platform = process.platform): Promise<Gateway> {
  if (platform === 'linux') {
    const [routes, arp] = await Promise.all([readFile('/proc/net/route', 'utf8'), readFile('/proc/net/arp', 'utf8')])
    return linuxGateway(routes, arp)
  }
  if (platform === 'win32') {
    const routes = (await exec('route', ['print', '-4'], { timeout: 3000 })).stdout
    const rows = [...routes.matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+(?:\.\d+){3})\s+\d+(?:\.\d+){3}\s+(\d+)/gm)]
      .sort((a, b) => Number(a[2]) - Number(b[2]))
    const address = rows[0]?.[1]
    if (!address) return {}
    const arp = (await exec('arp', ['-a', address], { timeout: 3000 })).stdout
    const mac = arp.match(/(?:[0-9a-f]{2}-){5}[0-9a-f]{2}/i)?.[0]
    return { address, ...(mac ? { mac } : {}) }
  }
  if (platform === 'darwin') {
    const routes = (await exec('route', ['-n', 'get', 'default'], { timeout: 3000 })).stdout
    const address = routes.match(/gateway:\s*(\S+)/)?.[1]
    if (!address) return {}
    const arp = (await exec('arp', ['-n', address], { timeout: 3000 })).stdout
    const mac = arp.match(/(?:[0-9a-f]{1,2}:){5}[0-9a-f]{1,2}/i)?.[0]
    return { address, ...(mac ? { mac } : {}) }
  }
  return {}
}
