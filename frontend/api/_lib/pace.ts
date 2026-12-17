/**
 * Pacing for an upstream with a request-rate limit, shared by every request
 * a function instance serves (module state): a token bucket (ratePerSecond,
 * at most `burst` at once), at most `concurrency` calls in flight, and a
 * circuit breaker that stops all calls for a while once the upstream says we
 * are going too fast.
 *
 * Uses Date.now and setTimeout, so fake timers drive it in tests.
 */
export class Pacer {
  readonly ratePerSecond: number
  readonly burst: number
  readonly concurrency: number
  private tokens: number
  private last = Date.now()
  private active = 0
  private openUntil = 0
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

  /** How many calls could start within ms from now, if nobody else called. */
  capacityWithin(ms: number): number {
    if (this.isOpen()) return 0
    this.refill()
    return Math.max(0, Math.floor(this.tokens + (this.ratePerSecond * Math.max(0, ms)) / 1000))
  }

  /**
   * Wait for a free slot and a token. Resolves false, without taking either,
   * if the signal aborts or the breaker opens first. After true, call
   * release() when the call is done.
   */
  async acquire(signal?: AbortSignal): Promise<boolean> {
    for (;;) {
      if (signal?.aborted || this.isOpen()) return false
      this.refill()
      if (this.active < this.concurrency && this.tokens >= 1) {
        this.tokens -= 1
        this.active++
        return true
      }
      const waitMs = this.active >= this.concurrency ? null : Math.ceil(((1 - this.tokens) * 1000) / this.ratePerSecond)
      await this.sleep(waitMs, signal)
    }
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
    this.wake()
  }

  /** Tests only: a fresh bucket, no calls in flight, breaker closed. */
  reset(): void {
    this.tokens = this.burst
    this.last = Date.now()
    this.active = 0
    this.openUntil = 0
    this.wake()
  }

  private wake(): void {
    for (const w of [...this.wakeups]) w()
  }

  /** Until ms pass (null: no timer), a release/trip/reset, or the signal aborts. */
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
