import type { Pitcher } from '@shared/types'
import { isMissed, nextFireAt } from '@shared/schedule'
import { readPitchers } from '../config'
import { FolderWatch } from './folder-watch'

// setTimeout overflows (and fires immediately) past ~24.8 days, which a monthly
// task can exceed, so long waits are split into hops.
const MAX_TIMEOUT_MS = 2 ** 31 - 1

/**
 * Owns the timers for scheduled Pitchers plus the launch-time on-open / catch-up
 * runs. Pours are handed off to an injected `pour` callback the main process
 * implements (it has the agent, history store, and window). Runs are serialized
 * through a queue and deferred while an interactive agent turn is active, so a
 * scheduled pour never collides with the user's own chat.
 */
export class PitcherScheduler {
  private timers = new Map<string, NodeJS.Timeout>()
  private queue = new Map<string, Set<string>>()
  private watches = new Map<string, FolderWatch>()
  private watchTimer?: NodeJS.Timeout
  private activePours = 0
  private watchErrors = new Map<string, string>()
  private draining = false
  private stopped = false

  constructor(
    private readonly cwd: string,
    private readonly pour: (p: Pitcher, arrivals: string[]) => Promise<void>,
    private readonly isBusy: () => boolean,
    private readonly watchStatus: (id: string, error?: string) => void = () => {}
  ) {}

  get errors(): Record<string, string> {
    return Object.fromEntries(this.watchErrors)
  }

  beginPour(): () => void {
    this.activePours++
    return () => {
      // A tool can create an output after the last poll but before completion.
      this.pollFolders()
      this.activePours--
    }
  }

  /** Call once after the window exists. Runs on-open + any missed scheduled
   * fires, then arms timers for future fires. */
  start(): void {
    this.stopped = false
    const pitchers = readPitchers(this.cwd).filter((p) => p.enabled)
    this.arm(pitchers)
    for (const p of pitchers) {
      if (p.trigger.type === 'on-open') this.enqueue(p.id)
      else if (isMissed(p)) this.enqueue(p.id)
    }
  }

  /** Re-read from disk and rebuild all timers (after a save or delete). */
  reload(): void {
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    this.arm(readPitchers(this.cwd).filter((p) => p.enabled))
  }

  /** Tear down every timer (on quit). */
  stop(): void {
    this.stopped = true
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    clearInterval(this.watchTimer)
    this.watchTimer = undefined
    this.watches.clear()
    this.queue.clear()
    this.watchErrors.clear()
  }

  private arm(pitchers: Pitcher[]): void {
    if (this.stopped) return
    const watching = new Set(pitchers.filter((p) => p.trigger.type === 'folder').map((p) => p.id))
    for (const id of this.watches.keys()) {
      if (!watching.has(id)) {
        this.watches.delete(id)
        this.queue.delete(id)
        this.setWatchError(id)
      }
    }
    for (const p of pitchers) {
      if (p.trigger.type === 'folder') {
        if (this.watches.get(p.id)?.path !== p.trigger.path) {
          this.queue.delete(p.id)
          this.watches.set(p.id, new FolderWatch(p.trigger.path))
        }
      } else this.schedule(p, new Date())
    }
    this.pollFolders()
    if (this.watches.size && !this.watchTimer) this.watchTimer = setInterval(() => this.pollFolders(), 1000)
    if (!this.watches.size && this.watchTimer) {
      clearInterval(this.watchTimer)
      this.watchTimer = undefined
    }
  }

  private setWatchError(id: string, error?: string): void {
    if (this.watchErrors.get(id) === error) return
    if (error) this.watchErrors.set(id, error)
    else this.watchErrors.delete(id)
    this.watchStatus(id, error)
  }

  private pollFolders(): void {
    const ready: [string, string[]][] = []
    for (const [id, watch] of this.watches) {
      try {
        const arrivals = watch.poll(this.activePours > 0)
        this.setWatchError(id)
        if (arrivals.length) ready.push([id, arrivals])
      } catch (error) {
        this.setWatchError(id, `Cannot watch ${watch.path}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    for (const [id, arrivals] of ready) this.enqueue(id, arrivals)
  }

  /** Arm the timer for `p`'s next fire strictly after `after`. */
  private schedule(p: Pitcher, after: Date): void {
    if (p.trigger.type === 'on-open' || p.trigger.type === 'folder') return
    const existing = this.timers.get(p.id)
    if (existing) clearTimeout(existing)

    let target: number
    if (p.trigger.type === 'interval') {
      target = after.getTime() + p.trigger.everyMinutes * 60_000
    } else {
      const next = nextFireAt(p.trigger, after)
      if (next == null) return
      target = next
    }

    // setTimeout (not setInterval) so we recompute after each fire, which is
    // robust to clock drift, DST, and the machine sleeping through a fire.
    const delay = target - Date.now()
    const isHop = delay > MAX_TIMEOUT_MS
    const timer = setTimeout(
      () => {
        if (isHop) {
          this.schedule(p, after) // only a hop of a long wait; recompute and keep waiting
          return
        }
        this.enqueue(p.id)
        // Re-arm from the fire time so a timer that lands a few ms early can't
        // pick the same fire again.
        this.schedule(p, new Date(Math.max(Date.now(), target)))
      },
      Math.min(Math.max(0, delay), MAX_TIMEOUT_MS)
    )
    this.timers.set(p.id, timer)
  }

  /** Queue a pour by id. Shared by timers and the manual "Pour now" path so
   * every run goes through the same serialized, busy-aware drain. */
  enqueue(id: string, arrivals: string[] = []): void {
    const pending = this.queue.get(id) ?? new Set<string>()
    for (const path of arrivals) pending.add(path)
    this.queue.set(id, pending)
    void this.drain()
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queue.size && !this.stopped) {
        // Never collide with an interactive turn; wait it out.
        if (this.isBusy()) {
          await new Promise((r) => setTimeout(r, 2000))
          continue
        }
        const next = this.queue.entries().next()
        if (next.done) break
        const [id, arrivals] = next.value
        this.queue.delete(id)
        const p = readPitchers(this.cwd).find((x) => x.id === id)
        if (!p || !p.enabled) continue
        try {
          await this.pour(p, [...arrivals])
        } catch (error) {
          console.error(`[pitcher] scheduled run failed (${id}):`, error)
        }
      }
    } finally {
      this.draining = false
    }
  }
}
