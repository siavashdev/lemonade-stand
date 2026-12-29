import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_INSTRUCTION_LENGTH, readProjectNotes } from '../src/main/agent/local-instructions'
import { needsSecretApproval } from '../src/main/mcp/secret-paths'
import { harness, say } from './helpers/scripted-agent'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'local-agent-preferences-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('local project notes', () => {
  it('loads a root note at turn start without saving it in chat history', async () => {
    writeFileSync(join(root, 'AGENTS.md'), 'Use the project vocabulary.')
    const h = harness({
      systemPrompt: 'Base prompt',
      agentOptions: { instructions: () => readProjectNotes(root) },
      steps: [say('Done.')]
    })
    await h.run()
    expect(h.requests[0].messages[0].content).toBe('Base prompt\n\nUse the project vocabulary.')
    expect(h.synced().some((message) => String(message.content).includes('project vocabulary'))).toBe(false)
  })

  it('ignores a missing note and refuses oversized notes', () => {
    expect(readProjectNotes(root)).toBe('')
    writeFileSync(join(root, 'AGENTS.md'), 'x'.repeat(MAX_INSTRUCTION_LENGTH + 1))
    expect(() => readProjectNotes(root)).toThrow(/at most/)
  })

  it.skipIf(process.platform === 'win32')('does not load notes through a symbolic link', () => {
    writeFileSync(join(root, '.env'), 'PLACEHOLDER=test')
    symlinkSync('.env', join(root, 'AGENTS.md'))
    expect(() => readProjectNotes(root)).toThrow(/symbolic link/)
  })
})

describe('secret file approval', () => {
  it('checks direct paths, bulk reads and source/destination fields', async () => {
    expect(await needsSecretApproval(root, { paths: ['README.md', 'config/.ENV.local'] })).toBe(true)
    expect(await needsSecretApproval(root, { source: '.ssh/id_ed25519', destination: 'backup' })).toBe(true)
    expect(await needsSecretApproval(root, { path: 'server.pem' })).toBe(true)
    expect(await needsSecretApproval(root, { path: 'server.md' })).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('recognizes a link to a protected file', async () => {
    writeFileSync(join(root, '.env'), 'PLACEHOLDER=test')
    symlinkSync('.env', join(root, 'config.txt'))
    expect(await needsSecretApproval(root, { path: 'config.txt' })).toBe(true)
  })
})
