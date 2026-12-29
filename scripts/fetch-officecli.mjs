// Download the pinned OfficeCLI engine for the CURRENT platform into
// resources/bin/officecli, where the Documents tool server finds it. The folder
// is bundled by electron-builder with the rest of resources/bin, but is not on
// any tool server's PATH.
//
// Every file is checked against a pinned SHA-256. To upgrade, change the version
// and every hash together, then rerun the Documents tests on real sample files.
//
// Run manually with:  node scripts/fetch-officecli.mjs [--force] [--optional]
// --optional warns instead of failing when the download is not possible.
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '1.0.167'
const RELEASE = `https://github.com/iOfficeAI/OfficeCLI/releases/download/v${VERSION}`
const SOURCE = `https://raw.githubusercontent.com/iOfficeAI/OfficeCLI/v${VERSION}`

const BINARIES = {
  'linux-x64': ['officecli-linux-x64', '9ed340e1ca20cb4a99f6d970777d835d01b4f5860dbf48c03551b521912f2505'],
  'linux-arm64': ['officecli-linux-arm64', 'c90042589a2c94a03797bbacbcec79141434fec8940fa970a153d95ce19f446e'],
  'darwin-x64': ['officecli-mac-x64', '9dcb32827d80299c6f20b82bff6db13360c303fe2e1e050be8d1c013c625bf45'],
  'darwin-arm64': ['officecli-mac-arm64', '1853bbdd313d5b01854ace3a92bccf460f6c9e22290567a8cc2b240242a3093e'],
  'win32-x64': ['officecli-win-x64.exe', '438f2b8ea82b5da25e1633b9d2cceb148b8f98179925a9cd89d6c889942f9b9f'],
  'win32-arm64': ['officecli-win-arm64.exe', 'f4803f60f05b2c5859c40e9d158cd0878a4a80d44921e473383aa6290c2e2241']
}

// Apache-2.0 requires the licence and notices to travel with the binary.
const NOTICES = {
  LICENSE: '7e282402a5a6db33995fe638bb3fe79013f9884d8f7d15a42e481c1e86aadda1',
  NOTICE: '3a4715b268e148a8e9566f5e835f766f5c95c3da4d6e5ddd908806a258a2f07b',
  'THIRD-PARTY-NOTICES.txt': '7e79e54cddf05f25681198429eb42e1401c1c53a3b29bf63744dc09411c029d8'
}

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'bin', 'officecli')
const FORCE = process.argv.includes('--force')
const OPTIONAL = process.argv.includes('--optional')

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

function isCurrent(path, hash) {
  return existsSync(path) && sha256(readFileSync(path)) === hash
}

async function download(url, dest, hash) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText} for ${url}`)
  const data = Buffer.from(await res.arrayBuffer())
  const actual = sha256(data)
  if (actual !== hash) {
    throw new ChecksumError(`checksum mismatch for ${url}: expected ${hash}, got ${actual}`)
  }
  const partial = `${dest}.partial`
  try {
    writeFileSync(partial, data)
    renameSync(partial, dest)
  } finally {
    rmSync(partial, { force: true })
  }
}

class ChecksumError extends Error {}

async function main() {
  const key = `${process.platform}-${process.arch}`
  const entry = BINARIES[key]
  if (!entry) throw new Error(`no OfficeCLI build for ${key}`)
  const [asset, hash] = entry
  const binary = join(OUT_DIR, process.platform === 'win32' ? 'officecli.exe' : 'officecli')
  mkdirSync(OUT_DIR, { recursive: true })

  if (FORCE || !isCurrent(binary, hash)) {
    console.log(`[fetch-officecli] downloading ${asset} ${VERSION}`)
    await download(`${RELEASE}/${asset}`, binary, hash)
  }
  if (process.platform !== 'win32') chmodSync(binary, 0o755)
  for (const [name, noticeHash] of Object.entries(NOTICES)) {
    const dest = join(OUT_DIR, name)
    if (FORCE || !isCurrent(dest, noticeHash)) await download(`${SOURCE}/${name}`, dest, noticeHash)
  }
  console.log(`[fetch-officecli] OfficeCLI ${VERSION} ready in ${OUT_DIR}`)
}

main().catch((err) => {
  // A wrong checksum is never excused: it means the download is not what was pinned.
  if (OPTIONAL && !(err instanceof ChecksumError)) {
    console.warn(`[fetch-officecli] skipped, the Documents tool will be unavailable: ${err.message}`)
    return
  }
  console.error('[fetch-officecli] failed:', err.message)
  process.exit(1)
})
