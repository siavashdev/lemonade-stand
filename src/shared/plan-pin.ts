import type { AgentMode, PlanStep, SavedPlan } from './types'

// The chat's plan, shared by the main process and the renderer. A running plan is
// pinned into the model's context as a system message so it survives compaction.
// The plan itself is saved with the conversation; older versions kept it only as
// that pin, which is still read back.

/** First line of the pinned-plan system message. */
export const PLAN_PIN_PREFIX = 'Current plan (not finished until every step is checked):'

const MARKS: Record<PlanStep['status'], string> = {
  completed: '[x]',
  'in-progress': '[~]',
  pending: '[ ]'
}

/** The steps as a checklist, one per line. */
export function planChecklist(steps: readonly PlanStep[]): string {
  return steps.map((s) => `${MARKS[s.status]} ${s.title}`).join('\n')
}

/** The pinned plan as a checklist, or '' when there is no plan to pin. */
export function renderPlanPin(plan?: PlanStep[] | null): string {
  if (!plan || plan.length === 0) return ''
  return `${PLAN_PIN_PREFIX}\n${planChecklist(plan)}`
}

/** A mode from a saved file or IPC; anything unknown is Check in, the most careful
 * of the modes that can change things. */
export function normalizeAgentMode(mode: unknown): AgentMode {
  return mode === 'plan' || mode === 'hands-free' ? mode : 'check-in'
}

/** A plan from a saved file or IPC, or null when it is not a usable one. */
export function normalizeSavedPlan(value: unknown): SavedPlan | null {
  if (!value || typeof value !== 'object') return null
  const { steps, summary, status } = value as Record<string, unknown>
  if (!Array.isArray(steps)) return null
  const valid = steps.filter(
    (s): s is PlanStep => !!s && typeof s.title === 'string' && Object.hasOwn(MARKS, s.status)
  )
  if (valid.length === 0) return null
  return {
    steps: valid,
    ...(typeof summary === 'string' && summary ? { summary } : {}),
    status: status === 'draft' || status === 'running' || status === 'done' ? status : 'paused'
  }
}

/** The plan as it is left when no turn is working on it. */
export function settlePlan(plan: SavedPlan | null): SavedPlan | null {
  if (plan?.status !== 'running') return plan
  return { ...plan, status: hasUnfinishedSteps(plan.steps) ? 'paused' : 'done' }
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
 * read the plan of a conversation saved by an older version. */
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
