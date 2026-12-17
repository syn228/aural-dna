/**
 * Time limits built on setTimeout (so fake timers drive them in tests, which
 * AbortSignal.timeout's internal timer would not).
 */

export interface Deadline {
  /** Aborts when the time is up or the parent signal aborts. */
  signal: AbortSignal
  /** Stop the timer (and stop listening to the parent). */
  clear(): void
}

export function deadline(ms: number, parent?: AbortSignal): Deadline {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(parent!.reason)
  if (parent?.aborted) controller.abort(parent.reason)
  else parent?.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new DOMException('The deadline passed', 'TimeoutError')), Math.max(0, ms))
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}

/**
 * The promise's outcome, or a rejection with the signal's reason as soon as
 * it aborts: for calls that may not watch the signal themselves.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {})
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/** Wait for every promise to settle, but at most ms. */
export async function settleWithin(promises: Promise<unknown>[], ms: number): Promise<void> {
  if (promises.length === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([Promise.allSettled(promises), new Promise(resolve => (timer = setTimeout(resolve, ms)))])
  clearTimeout(timer)
}
