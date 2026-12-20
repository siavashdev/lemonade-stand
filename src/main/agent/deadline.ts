// A deadline for a run that nobody is watching: a scheduled task has no one to press
// Stop, so a hung tool call would leave it running forever. The run is given up on when
// it has shown no sign of life for `idleMs`, and at `ceilingAt` whatever it is doing.
// A sign of life is anything the host reports with `touch()`. While `busy()` says that
// something of this run is working (a model call in flight, which has a watchdog of its
// own) the idle clock starts over instead of running out.

export type DeadlineKind = 'idle' | 'ceiling'

export interface RunDeadlineOptions {
  /** Milliseconds without a sign of life before the run is given up on. */
  idleMs: number
  /** The moment (epoch milliseconds) the run is stopped whatever it is doing. An
   * absolute time, so every attempt of one task shares the same ceiling. */
  ceilingAt: number
  /** True while something of this run is known to be working. */
  busy?: () => boolean
  /** Called once, with the deadline that ran out. */
  onExpire: (kind: DeadlineKind) => void
}

export class RunDeadline {
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private ceilingTimer: ReturnType<typeof setTimeout> | undefined
  private finished = false

  constructor(private readonly options: RunDeadlineOptions) {
    this.arm()
    this.ceilingTimer = setTimeout(
      () => this.expire('ceiling'),
      Math.max(0, options.ceilingAt - Date.now())
    )
  }

  /** A sign of life: the idle clock starts over. */
  touch(): void {
    if (!this.finished) this.arm()
  }

  /** The run is over: nothing fires after this. */
  stop(): void {
    this.finished = true
    clearTimeout(this.idleTimer)
    clearTimeout(this.ceilingTimer)
  }

  private arm(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (this.options.busy?.()) return this.arm()
      this.expire('idle')
    }, this.options.idleMs)
  }

  private expire(kind: DeadlineKind): void {
    if (this.finished) return
    this.stop()
    this.options.onExpire(kind)
  }
}
