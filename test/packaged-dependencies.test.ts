import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))

interface Manifest {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

const manifest = (dir: string): Manifest =>
  JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest

function locate(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (dir === dirname(dir)) return undefined
  }
}

describe('packaged app dependencies', () => {
  // electron-builder can leave out a package that is only there as a peer, even
  // though npm installs it: dev and tests work, the installed app cannot start.
  it('reaches every required peer through plain dependencies', () => {
    const packed = new Set([root])
    for (const dir of packed) {
      const { dependencies, optionalDependencies } = manifest(dir)
      for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) {
        const found = locate(dir, name)
        if (found) packed.add(found)
      }
    }

    const missing: string[] = []
    for (const dir of packed) {
      const { peerDependencies, peerDependenciesMeta } = manifest(dir)
      for (const name of Object.keys(peerDependencies ?? {})) {
        if (peerDependenciesMeta?.[name]?.optional) continue
        const found = locate(dir, name)
        if (!found || !packed.has(found)) missing.push(`${name} (peer of ${relative(root, dir)})`)
      }
    }
    expect(missing).toEqual([])
  })
})
