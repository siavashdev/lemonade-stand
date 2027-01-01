export function pitcherToolRefusalError(
  deniedTools: ReadonlySet<string>,
  blockedTools: ReadonlySet<string>
): string | undefined {
  const reasons: string[] = []
  if (deniedTools.size) {
    const names = [...deniedTools].map((tool) => `"${tool}"`).join(', ')
    reasons.push(`Approval denied for ${names}.`)
  }
  if (blockedTools.size) {
    const names = [...blockedTools].map((tool) => `"${tool}"`).join(', ')
    const plural = blockedTools.size > 1
    reasons.push(`This task tried to use ${names} but ${plural ? 'those tools are' : 'that tool is'} not in its allowed tools. Edit the Pitcher to allow ${plural ? 'them' : 'it'} (and make sure the tool's server is connected in the Pantry).`)
  }
  return reasons.length ? reasons.join(' ') : undefined
}
