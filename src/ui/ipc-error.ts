export function displayIpcError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const wrapped = /^(?:Error: )?Error invoking remote method '[^']+': (?:Error: )?(.+)$/s.exec(message)
  if (!wrapped) return message
  console.error(error)
  return wrapped[1]
}
