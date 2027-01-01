import { expect, it, vi } from 'vitest'
import { displayIpcError } from '../src/ui/ipc-error'

it('shows the actionable IPC error while logging the original', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const error = new Error("Error invoking remote method 'agent:undo-file-change': Error: The file changed.")
  try {
    expect(displayIpcError(error)).toBe('The file changed.')
    expect(log).toHaveBeenCalledWith(error)
  } finally {
    log.mockRestore()
  }
})

it('leaves an unwrapped error message intact', () => {
  expect(displayIpcError(new Error('Shortcut unavailable.'))).toBe('Shortcut unavailable.')
})
