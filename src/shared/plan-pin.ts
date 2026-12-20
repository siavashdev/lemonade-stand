import type { PlanStep } from './types'

// The agent's plan is pinned into the model's context as a system message, so it
// survives compaction and carries over to the next turn when a turn ends early.
// Both the main process (writing and re-reading it) and the renderer (showing the
// plan bar again) use this one format.

/** First line of the pinned-plan system message. */
export const PLAN_PIN_PREFIX = 'Current plan (not finished until every step is checked):'

const MARKS: Record<PlanStep['status'], string> = {
  completed: '[x]',
  'in-progress': '[~]',
  pending: '[ ]'
}

/** The pinned plan as a checklist, or '' when there is no plan to pin. */
export function renderPlanPin(plan?: PlanStep[] | null): string {
  if (!plan || plan.length === 0) return ''
  const lines = plan.map((s) => `${MARKS[s.status]} ${s.title}`).join('\n')
  return `${PLAN_PIN_PREFIX}\n${lines}`
}

/** Read a pinned-plan message back into steps, or null when `content` isn't one. */
export function parsePlanPin(content: unknown): PlanStep[] | null {
  if (typeof content !== 'string' || !content.startsWith(PLAN_PIN_PREFIX)) return null
  const steps: PlanStep[] = []
  for (const line of content.slice(PLAN_PIN_PREFIX.length).split('\n')) {
    const match = /^\[([x~ ])\]\s+(.+)$/.exec(line.trim())
    if (!match) continue
    const status = match[1] === 'x' ? 'completed' : match[1] === '~' ? 'in-progress' : 'pending'
    steps.push({ title: match[2].trim(), status })
  }
  return steps
}

/** True while at least one step is not completed. */
export function hasUnfinishedSteps(plan: readonly PlanStep[] | null | undefined): boolean {
  return !!plan && plan.some((s) => s.status !== 'completed')
}

/** The unfinished plan pinned in `messages` (the last pin wins), or null. Used to
 * show the plan bar again when a new turn picks up where an early end left off. */
export function unfinishedPlanFrom(
  messages: readonly { role: string; content?: unknown }[]
): PlanStep[] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'system') continue
    const steps = parsePlanPin(m.content)
    if (steps) return hasUnfinishedSteps(steps) ? steps : null
  }
  return null
}
