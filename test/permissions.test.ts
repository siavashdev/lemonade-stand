import { describe, expect, it } from 'vitest'
import { ToolGrants } from '../src/main/agent/permissions'

const read = { server: 'filesystem', qualified: 'filesystem__read_file' }
const write = { server: 'filesystem', qualified: 'filesystem__write_file' }
const fetch = { server: 'fetch', qualified: 'fetch__fetch' }

describe('ToolGrants', () => {
  it('covers every function of an allowed server, and no other server', () => {
    const grants = new ToolGrants()
    expect(grants.allows('a', 'ask-per-tool', read)).toBe(false)
    expect(grants.decide('a', 'always-server', read)).toBe(true)
    expect(grants.allows('a', 'ask-per-tool', write)).toBe(true)
    expect(grants.allows('a', 'ask-per-tool', fetch)).toBe(false)
  })

  it('keeps grants to the chat that gave them', () => {
    const grants = new ToolGrants()
    grants.decide('a', 'always-server', read)
    grants.decide('a', 'always', fetch)
    expect(grants.allows('b', 'ask-per-tool', read)).toBe(false)
    expect(grants.allows('b', 'manual', fetch)).toBe(false)
  })

  it('ignores server grants in manual mode but keeps "always allow"', () => {
    const grants = new ToolGrants()
    grants.decide('a', 'always-server', read)
    grants.decide('a', 'always', write)
    expect(grants.allows('a', 'manual', read)).toBe(false)
    expect(grants.allows('a', 'manual', write)).toBe(true)
  })

  it('remembers nothing from "allow once" or "deny"', () => {
    const grants = new ToolGrants()
    expect(grants.decide('a', 'approve', read)).toBe(true)
    expect(grants.decide('a', 'deny', read)).toBe(false)
    expect(grants.allows('a', 'ask-per-tool', read)).toBe(false)
  })
})
