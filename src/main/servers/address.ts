// Servers other than Lemonade are only used on this machine or a private network,
// so that chats don't leave it through a cloud API.
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export type AddressScope = 'private' | 'public' | 'unknown'

export function isPrivateIp(address: string): boolean {
  let ip = address.toLowerCase()
  // IPv4 written as IPv6, dotted or in the hex form URLs normalise to.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip)
  if (mapped) {
    const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)]
    ip = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
  }
  ip = ip.replace(/^::ffff:(?=\d+\.)/, '')
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      // 100.64.0.0/10 is what Tailscale hands out.
      (a === 100 && b >= 64 && b <= 127)
    )
  }
  if (isIP(ip) !== 6) return false
  return ip === '::1' || ip === '::' || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip)
}

async function resolveAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((entry) => entry.address)
}

/** Where `url` points. A name counts as private only if every address it has is. */
export async function addressScope(
  url: string,
  resolve: (host: string) => Promise<string[]> = resolveAll
): Promise<AddressScope> {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  } catch {
    return 'unknown'
  }
  if (!host) return 'unknown'
  if (isIP(host)) return isPrivateIp(host) ? 'private' : 'public'
  if (host === 'localhost' || /\.(localhost|local|ts\.net)$/.test(host)) return 'private'
  try {
    const addresses = await resolve(host)
    if (addresses.length === 0) return 'unknown'
    return addresses.every(isPrivateIp) ? 'private' : 'public'
  } catch {
    return 'unknown'
  }
}

export function blockedAddressMessage(url: string, scope: 'public' | 'unknown'): string {
  return scope === 'unknown'
    ? `Couldn't look up the server address ${url}.`
    : `${url} is a public address. Apart from Lemonade, Lemonade Stand only uses servers on ` +
        'this computer or your private network.'
}
