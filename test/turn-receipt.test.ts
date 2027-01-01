import { describe, expect, it } from 'vitest'
import { recordTurnReceipt } from '../src/shared/turn-receipt'

describe('app-built turn receipts', () => {
  it('records unique changed files and successful browser navigations without URL secrets', () => {
    let receipt = recordTurnReceipt(undefined, {
      type: 'tool_result', server: 'filesystem', tool: 'write_file', ok: true, preview: 'Written',
      fileChange: { path: '/work/report.docx', diff: '+content' }
    })
    receipt = recordTurnReceipt(receipt, {
      type: 'tool_result', server: 'filesystem', tool: 'write_file', ok: true, preview: 'Written',
      fileChange: { path: '/work/report.docx', diff: '+content' }
    })
    receipt = recordTurnReceipt(receipt, {
      type: 'tool_result', server: 'playwright', tool: 'browser_navigate', ok: true,
      args: { url: 'https://user:password@example.com/report?token=secret#section' }, preview: 'Opened'
    })
    expect(receipt).toEqual({
      files: ['/work/report.docx'],
      pages: ['https://example.com/report'],
      failures: []
    })
  })

  it('records call failures but does not infer files or pages from arbitrary output', () => {
    const receipt = recordTurnReceipt(undefined, {
      type: 'tool_result', server: 'playwright', tool: 'browser_snapshot', ok: false,
      args: { url: 'https://example.com' }, preview: 'Timed out'
    })
    expect(receipt).toEqual({
      files: [],
      pages: [],
      failures: ['playwright → browser_snapshot: Timed out']
    })
  })

  it('uses mutation arguments instead of a tool name when the server cannot report a file path', () => {
    const receipt = recordTurnReceipt(undefined, {
      type: 'tool_result', server: 'filesystem', tool: 'move_file', ok: true,
      args: { source: '/work/old.txt', destination: '/work/new.txt' },
      preview: 'Moved',
      fileChange: { path: 'filesystem__move_file', diff: '', warning: 'No undo support.' }
    })
    expect(receipt.files).toEqual(['/work/old.txt', '/work/new.txt'])
  })

  it('does not claim a denied write changed a file', () => {
    const receipt = recordTurnReceipt(undefined, {
      type: 'tool_result', server: 'filesystem', tool: 'write_file', ok: false,
      args: { path: '/work/denied.txt', content: 'not written' }, preview: 'Denied by user'
    })
    expect(receipt.files).toEqual([])
    expect(receipt.failures).toEqual(['filesystem → write_file: Denied by user'])
  })

  it('bounds large receipts and identifies omitted items', () => {
    let receipt
    for (let i = 0; i < 21; i++) {
      receipt = recordTurnReceipt(receipt, {
        type: 'tool_result', server: 'filesystem', tool: 'write_file', ok: true, preview: 'Written',
        fileChange: { path: `/work/${i}.txt`, diff: '+content' }
      })
    }
    expect(receipt?.files).toHaveLength(20)
    expect(receipt?.truncated).toBe(true)
  })
})
