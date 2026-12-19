// Shows that the agent is working: an indeterminate progress bar on the
// taskbar/dock icon, plus a marching-awning icon animation on Windows and macOS
// and a running-task count on Ubuntu. Every running unit of work (an interactive
// turn or a Pitcher pour) holds a token from begin(); everything stops when the
// last token is released.

export const FRAME_COUNT = 8
const FRAME_INTERVAL_MS = 150
const SWEEP_INTERVAL_MS = 250
const SWEEP_STEPS = 6
// Unity hides the bar at exactly 0 and 1, so sweep strictly inside that range.
const SWEEP_MIN = 0.1
const SWEEP_MAX = 0.9

function sweepValue(tick: number): number {
  return SWEEP_MIN + ((SWEEP_MAX - SWEEP_MIN) * (tick % SWEEP_STEPS)) / (SWEEP_STEPS - 1)
}

// Electron's setProgressBar: a value below 0 removes the bar, above 1 is
// indeterminate.
export const PROGRESS_NONE = -1
export const PROGRESS_INDETERMINATE = 2

export interface BusyHost {
  setProgress(value: number): void
  // Show animation frame `index`, or restore the normal icon for null.
  setFrame(index: number | null): void
  setBadge(count: number): void
}

export class BusyIndicator {
  private count = 0
  private tick = 0
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly host: BusyHost,
    private readonly platform: NodeJS.Platform
  ) {}

  get active(): boolean {
    return this.count > 0
  }

  // Returns an idempotent release function.
  begin(): () => void {
    this.count++
    if (this.count === 1) this.start()
    else this.guard(() => this.host.setBadge(this.badgeCount()))
    let released = false
    return () => {
      if (released) return
      released = true
      this.count--
      if (this.count === 0) this.stop()
      else this.guard(() => this.host.setBadge(this.badgeCount()))
    }
  }

  // Only Ubuntu shows the count; a badge on the macOS dock would be noise next
  // to the progress bar.
  private badgeCount(): number {
    return this.platform === 'linux' ? this.count : 0
  }

  private start(): void {
    this.tick = 0
    this.guard(() => {
      this.host.setBadge(this.badgeCount())
      if (this.platform === 'linux') {
        // The Unity launcher API (Ubuntu Dock) has no indeterminate mode, so
        // sweep a determinate bar instead.
        this.host.setProgress(sweepValue(0))
        this.timer = setInterval(() => this.step(), SWEEP_INTERVAL_MS)
      } else {
        this.host.setProgress(PROGRESS_INDETERMINATE)
        this.host.setFrame(0)
        this.timer = setInterval(() => this.step(), FRAME_INTERVAL_MS)
      }
    })
    // An interval must never keep the process alive on its own.
    this.timer?.unref?.()
  }

  private step(): void {
    this.tick++
    this.guard(() => {
      if (this.platform === 'linux') {
        this.host.setProgress(sweepValue(this.tick))
      } else {
        this.host.setFrame(this.tick % FRAME_COUNT)
      }
    })
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.guard(() => {
      this.host.setProgress(PROGRESS_NONE)
      this.host.setFrame(null)
      this.host.setBadge(0)
    })
  }

  // Cosmetic only: a failing OS call must never break or leak an agent turn.
  private guard(fn: () => void): void {
    try {
      fn()
    } catch (err) {
      console.warn('[busy] indicator update failed:', err)
    }
  }
}
