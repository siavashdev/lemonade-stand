import 'reflect-metadata'
import { createHash, webcrypto } from 'node:crypto'
import { isIP } from 'node:net'
import { AsnConvert } from '@peculiar/asn1-schema'
import { GeneralName, GeneralSubtree, GeneralSubtrees, NameConstraints } from '@peculiar/asn1-x509'
import * as x509 from '@peculiar/x509'

const DAY = 86_400_000
const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const
const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16']

export interface AuthorityRecord {
  hostname: string
  certificate: string
  key: string
}

export interface CertificateStore {
  read(): AuthorityRecord | null
  write(record: AuthorityRecord): void
}

export interface KeyProtection {
  encrypt(pem: string): string
  decrypt(value: string): string
  warning?: string
}

export interface ServerCertificate {
  hostname: string
  address: string
  certificate: string
  key: string
  ca: string
  fingerprint: string
  expiresAt: number
}

export function localHostname(hostname: string): string {
  const base = hostname.toLowerCase().replace(/\.local\.?$/, '').replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 42).replace(/-+$/, '')
  return `lemonade-${base || 'computer'}.local`
}

export function isPrivateIPv4(address: string): boolean {
  if (isIP(address) !== 4) return false
  const [a, b] = address.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254)
}

export function certificateFingerprint(pem: string): string {
  return createHash('sha256').update(Buffer.from(new x509.X509Certificate(pem).rawData)).digest('hex')
    .toUpperCase().match(/.{2}/g)!.join(':')
}

function pemKey(raw: ArrayBuffer): string {
  return x509.PemConverter.encode(raw, 'PRIVATE KEY')
}

function keys(): Promise<webcrypto.CryptoKeyPair> {
  return webcrypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify'])
}

function nameConstraints(hostname: string): x509.Extension {
  const names = [
    new GeneralName({ dNSName: hostname }),
    ...PRIVATE_RANGES.map((range) => new GeneralName({ iPAddress: range }))
  ]
  return new x509.Extension('2.5.29.30', true, AsnConvert.serialize(new NameConstraints({
    permittedSubtrees: new GeneralSubtrees(names.map((base) => new GeneralSubtree({ base })))
  })))
}

async function createAuthority(hostname: string): Promise<{ certificate: x509.X509Certificate; key: webcrypto.CryptoKey; pem: string }> {
  const pair = await keys()
  const now = new Date()
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    name: `CN=Lemonade Stand ${hostname}`,
    notBefore: new Date(now.getTime() - 5 * 60_000),
    notAfter: new Date(now.getTime() + 3650 * DAY),
    signingAlgorithm: ALGORITHM,
    keys: pair,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      nameConstraints(hostname)
    ]
  }, webcrypto)
  const pem = pemKey(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey))
  return { certificate, key: pair.privateKey, pem }
}

async function importKey(pem: string): Promise<webcrypto.CryptoKey> {
  return webcrypto.subtle.importKey('pkcs8', x509.PemConverter.decodeFirst(pem),
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])
}

/** The CA is private and name-constrained; a stolen key cannot vouch for public sites. */
export class CertificateManager {
  private authority: { hostname: string; certificate: x509.X509Certificate; key: webcrypto.CryptoKey } | undefined
  private cachedLeaf: ServerCertificate | undefined

  constructor(private readonly store: CertificateStore, private readonly protection: KeyProtection, private readonly host: string) {}

  async initialize(): Promise<{ hostname: string; certificate: string; fingerprint: string; warning?: string }> {
    const saved = this.store.read()
    if (saved) {
      if (!saved.hostname.endsWith('.local') || !saved.certificate || !saved.key) throw new Error('Phone access certificate data is invalid.')
      const certificate = new x509.X509Certificate(saved.certificate)
      const key = await importKey(this.protection.decrypt(saved.key))
      if (!await certificate.verify({ signatureOnly: true }, webcrypto)) throw new Error('Phone access certificate signature is invalid.')
      const challenge = new Uint8Array([1, 2, 3])
      const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, challenge)
      if (!await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await certificate.publicKey.export(webcrypto), signature, challenge)) {
        throw new Error('Phone access certificate and private key do not match.')
      }
      if (certificate.notAfter.getTime() < Date.now() + 30 * DAY) {
        throw new Error('The phone-access certificate is expiring. Reset it on this computer and pair phones again.')
      }
      this.authority = { hostname: saved.hostname, certificate, key }
    } else {
      const hostname = localHostname(this.host)
      const created = await createAuthority(hostname)
      this.store.write({ hostname, certificate: created.certificate.toString('pem'), key: this.protection.encrypt(created.pem) })
      this.authority = { hostname, certificate: created.certificate, key: created.key }
    }
    const hostname = this.authority.hostname
    return {
      hostname, certificate: this.authority.certificate.toString('pem'),
      fingerprint: certificateFingerprint(this.authority.certificate.toString('pem')),
      ...(this.protection.warning ? { warning: this.protection.warning } : {})
    }
  }

  async leaf(address: string): Promise<ServerCertificate> {
    if (!this.authority) await this.initialize()
    const authority = this.authority!
    const hostname = authority.hostname
    if (this.cachedLeaf?.address === address && this.cachedLeaf.expiresAt - Date.now() > 30 * DAY) return this.cachedLeaf
    if (isIP(address) !== 4 || (address !== '127.0.0.1' && !isPrivateIPv4(address))) {
      throw new Error('Phone access requires a private IPv4 network.')
    }
    const pair = await keys()
    const now = new Date()
    const notAfter = new Date(Math.min(now.getTime() + 397 * DAY, authority.certificate.notAfter.getTime()))
    const names: x509.JsonGeneralNames = [{ type: 'dns', value: hostname }]
    if (isPrivateIPv4(address)) names.push({ type: 'ip', value: address })
    const leaf = await x509.X509CertificateGenerator.create({
      subject: `CN=${hostname}`,
      issuer: authority.certificate.subject,
      notBefore: new Date(now.getTime() - 5 * 60_000),
      notAfter,
      signingAlgorithm: ALGORITHM,
      publicKey: pair.publicKey,
      signingKey: authority.key,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
        new x509.SubjectAlternativeNameExtension(names)
      ]
    }, webcrypto)
    const ca = authority.certificate.toString('pem')
    this.cachedLeaf = {
      hostname, address, certificate: leaf.toString('pem'),
      key: pemKey(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey)),
      ca, fingerprint: certificateFingerprint(ca), expiresAt: notAfter.getTime()
    }
    return this.cachedLeaf
  }
}
