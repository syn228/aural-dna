/**
 * Pacing for an upstream with a request-rate limit, shared by every request
 * a function instance serves (module state): a token bucket (ratePerSecond,
 * at most `burst` at once), at most `concurrency` calls in flight, and a
 * circuit breaker that stops all calls for a while once the upstream says we
 * are going too fast.
 *
 * A request plans its calls ahead (reserve): capacityWithin leaves calls
 * planned by other requests out, so concurrent requests on the same instance
 * divide the capacity instead of each counting on all of it. Calls get their
 * turn in plan order (the calls of a plan made earlier first, then in the
 * order they asked), so each request's calls start when its plan expected.
 * Calls without a plan come last.
 *
 * Uses Date.now and setTimeout, so fake timers drive it in tests.
 */

/** Calls a request has planned with a Pacer (Pacer.reserve). */
export class Plan {
  /** Plans made earlier have smaller numbers: their calls go first. */
  readonly seq: number
  private left: number
  private readonly unplan: (n: number) => void
  private readonly drainedCallbacks: (() => void)[] = []

  constructor(n: number, unplan: (n: number) => void, seq: number) {
    this.left = Math.max(0, Math.floor(n))
    this.unplan = unplan
    this.seq = seq
  }

  /** Planned calls that have neither started nor been given up. */
  get remaining(): number {
    return this.left
  }

  /** One planned call has started, or will not: it is no longer counted. */
  settleOne(): void {
    if (this.left === 0) return
    this.left--
    this.unplan(1)
    if (this.left === 0) this.drained()
  }

  /** Give up every planned call that has not started (the request is done with the upstream). */
  release(): void {
    if (this.left === 0) return
    this.unplan(this.left)
    this.left = 0
    this.drained()
  }

  /** Run fn once nothing is left planned (at once, if that is already so). */
  whenDrained(fn: () => void): void {
    if (this.left === 0) fn()
    else this.drainedCallbacks.push(fn)
  }

  private drained(): void {
    for (const fn of this.drainedCallbacks.splice(0)) fn()
  }
}

export class Pacer {
  readonly ratePerSecond: number
  readonly burst: number
  readonly concurrency: number
  private tokens: number
  private last = Date.now()
  private active = 0
  private openUntil = 0
  /** Calls planned by requests (reserve) that have not started yet. */
  private planned = 0
  private plans = 0
  private arrivals = 0
  /** Callers waiting for a turn, in turn order (plan, then arrival). */
  private queue: { seq: number; arrival: number }[] = []
  private readonly wakeups = new Set<() => void>()

  constructor(ratePerSecond: number, burst: number, concurrency: number) {
    this.ratePerSecond = ratePerSecond
    this.burst = burst
    this.concurrency = concurrency
    this.tokens = burst
  }

  private refill(now = Date.now()): void {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) * this.ratePerSecond) / 1000)
    this.last = now
  }

  /** The breaker is open: no calls until it closes. */
  isOpen(now = Date.now()): boolean {
    return now < this.openUntil
  }

  /** Open the breaker for ms (callers waiting for a turn give up). */
  trip(ms: number): void {
    this.openUntil = Math.max(this.openUntil, Date.now() + ms)
    this.wake()
  }

  /**
   * How many more calls could start within ms from now: the tokens there are
   * plus what the bucket refills in that time, less the calls already planned
   * (by any request) and not started yet.
   */
  capacityWithin(ms: number): number {
    if (this.isOpen()) return 0
    this.refill()
    return Math.max(0, Math.floor(this.tokens + (this.ratePerSecond * Math.max(0, ms)) / 1000) - this.planned)
  }

  /**
   * Plan n calls: until each has started (acquire with this plan) or the plan
   * is released, capacityWithin counts it as taken.
   */
  reserve(n: number): Plan {
    const plan = new Plan(n, k => (this.planned = Math.max(0, this.planned - k)), this.plans++)
    this.planned += plan.remaining
    return plan
  }

  /**
   * Wait for this caller's turn (plan order, see above), a free slot and a
   * token. Resolves false, without taking either, if the signal aborts or the
   * breaker opens first. After true, call release() when the call is done.
   * Either way, one call of `plan` (if given) is settled.
   */
  async acquire(signal?: AbortSignal, plan?: Plan): Promise<boolean> {
    const ticket = { seq: plan?.seq ?? Number.MAX_SAFE_INTEGER, arrival: this.arrivals++ }
    const at = this.queue.findIndex(t => t.seq > ticket.seq)
    this.queue.splice(at < 0 ? this.queue.length : at, 0, ticket)
    this.wake() // a caller now behind this one stops waiting for the bucket
    try {
      for (;;) {
        if (signal?.aborted || this.isOpen()) return false
        this.refill()
        const first = this.queue[0] === ticket
        if (first && this.active < this.concurrency && this.tokens >= 1) {
          this.tokens -= 1
          this.active++
          return true
        }
        // Only the first in line waits for the bucket; the others for their turn
        const waitMs = !first || this.active >= this.concurrency ? null : Math.ceil(((1 - this.tokens) * 1000) / this.ratePerSecond)
        await this.sleep(waitMs, signal)
      }
    } finally {
      const i = this.queue.indexOf(ticket)
      if (i >= 0) this.queue.splice(i, 1)
      plan?.settleOne()
      this.wake() // the next in line may go
    }
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
    this.wake()
  }

  /** Tests only: a fresh bucket, no calls in flight or planned, nobody waiting, breaker closed. */
  reset(): void {
    this.tokens = this.burst
    this.last = Date.now()
    this.active = 0
    this.openUntil = 0
    this.planned = 0
    this.queue = []
    this.wake()
  }

  private wake(): void {
    for (const w of [...this.wakeups]) w()
  }

  /** Until ms pass (null: no timer), a release/trip/reset/turn change, or the signal aborts. */
  private sleep(ms: number | null, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        clearTimeout(timer)
        this.wakeups.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      if (ms !== null) timer = setTimeout(done, ms)
      this.wakeups.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }
}
