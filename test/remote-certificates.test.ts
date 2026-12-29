import 'reflect-metadata'
import { describe, expect, it } from 'vitest'
import { webcrypto } from 'node:crypto'
import { createServer } from 'node:https'
import { connect, checkServerIdentity, type PeerCertificate } from 'node:tls'
import { isIP } from 'node:net'
import { once } from 'node:events'
import * as x509 from '@peculiar/x509'
import { CertificateManager, certificateFingerprint, isPrivateIPv4, localHostname, type AuthorityRecord } from '../src/main/remote/certificates'

const protection = {
  encrypt: (value: string) => `encrypted:${Buffer.from(value).toString('base64')}`,
  decrypt: (value: string) => Buffer.from(value.slice('encrypted:'.length), 'base64').toString()
}

function harness() {
  let record: AuthorityRecord | null = null
  const store = { read: () => record, write: (value: AuthorityRecord) => { record = value } }
  const manager = new CertificateManager(store, protection, 'My-PC')
  return { manager, store, record: () => record! }
}

async function handshake(cert: string, key: string, ca: string, name: string): Promise<boolean> {
  const server = createServer({ cert, key }, (_req, res) => res.end('ok'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  try {
    return await new Promise<boolean>((resolve) => {
      // The test listens on loopback but checks the certificate against the name a phone would type.
      const identity = isIP(name) ? { checkServerIdentity: (_host: string, peer: PeerCertificate) => checkServerIdentity(name, peer) } : { servername: name }
      const socket = connect({ host: '127.0.0.1', port: address.port, ca, ...identity, rejectUnauthorized: true }, () => {
        resolve(socket.authorized)
        socket.end()
      })
      socket.on('error', () => resolve(false))
    })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function arbitraryLeaf(record: AuthorityRecord, names: x509.JsonGeneralNames): Promise<{ cert: string; key: string }> {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const
  const pair = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])
  const ca = new x509.X509Certificate(record.certificate)
  const key = await webcrypto.subtle.importKey('pkcs8', x509.PemConverter.decodeFirst(protection.decrypt(record.key)), algorithm, true, ['sign'])
  const cert = await x509.X509CertificateGenerator.create({
    subject: 'CN=test', issuer: ca.subject, signingAlgorithm: algorithm,
    publicKey: pair.publicKey, signingKey: key,
    extensions: [new x509.BasicConstraintsExtension(false, undefined, true), new x509.SubjectAlternativeNameExtension(names)]
  }, webcrypto)
  return { cert: cert.toString('pem'), key: x509.PemConverter.encode(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY') }
}

describe('phone access certificates', () => {
  it('creates a reusable, name-constrained CA and protects its private key', async () => {
    const { manager, store, record } = harness()
    const first = await manager.initialize()
    expect(first.hostname).toBe('lemonade-my-pc.local')
    expect(first.fingerprint).toMatch(/^([A-F0-9]{2}:){31}[A-F0-9]{2}$/)
    expect(record().key).toMatch(/^encrypted:/)
    expect(record().key).not.toContain('BEGIN PRIVATE KEY')
    expect(certificateFingerprint(record().certificate)).toBe(first.fingerprint)
    const second = new CertificateManager(store, protection, 'renamed')
    expect((await second.initialize()).hostname).toBe(first.hostname)
    expect((await second.initialize()).fingerprint).toBe(first.fingerprint)
  })

  it('accepts its hostname and address but rejects other names and public sites', async () => {
    const { manager, record } = harness()
    const ca = await manager.initialize()
    const leaf = await manager.leaf('192.168.1.20')
    expect(await handshake(leaf.certificate, leaf.key, leaf.ca, ca.hostname)).toBe(true)
    expect(await handshake(leaf.certificate, leaf.key, leaf.ca, '192.168.1.20')).toBe(true)
    const publicAddress = await arbitraryLeaf(record(), [{ type: 'ip', value: '8.8.8.8' }])
    expect(await handshake(publicAddress.cert, publicAddress.key, leaf.ca, '8.8.8.8')).toBe(false)
    const wrong = await arbitraryLeaf(record(), [{ type: 'dns', value: 'nas.local' }])
    expect(await handshake(wrong.cert, wrong.key, leaf.ca, 'nas.local')).toBe(false)
    const publicSite = await arbitraryLeaf(record(), [{ type: 'dns', value: 'mail.google.com' }])
    expect(await handshake(publicSite.cert, publicSite.key, leaf.ca, 'mail.google.com')).toBe(false)
  })

  it('reissues for a changed LAN address without changing the trusted CA', async () => {
    const { manager } = harness()
    const first = await manager.leaf('192.168.1.20')
    const second = await manager.leaf('10.0.0.5')
    expect(second.fingerprint).toBe(first.fingerprint)
    expect(second.certificate).not.toBe(first.certificate)
    expect(await manager.leaf('10.0.0.5')).toBe(second)
    await expect(manager.leaf('8.8.8.8')).rejects.toThrow('private IPv4')
  })

  it('recognizes only private and link-local IPv4 addresses', () => {
    expect(isPrivateIPv4('10.0.0.1')).toBe(true)
    expect(isPrivateIPv4('172.31.255.255')).toBe(true)
    expect(isPrivateIPv4('192.168.1.1')).toBe(true)
    expect(isPrivateIPv4('169.254.1.2')).toBe(true)
    expect(isPrivateIPv4('172.32.0.1')).toBe(false)
    expect(isPrivateIPv4('8.8.8.8')).toBe(false)
    expect(isPrivateIPv4('127.0.0.1')).toBe(false)
    expect(localHostname('MY PC.local')).toBe('lemonade-my-pc.local')
  })
})
