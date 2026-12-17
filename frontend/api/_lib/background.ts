/**
 * Work that must finish even if the response has already been sent, or the
 * client went away (with "supportsCancellation" Vercel ends the function on
 * a disconnect, and anything not handed to waitUntil is lost). On Vercel,
 * waitUntil keeps the function alive until the promise settles (within its
 * maxDuration); elsewhere (tests, `npm run dev`) it does nothing, and the
 * process simply carries on.
 */
import { waitUntil } from '@vercel/functions'

export function finishInBackground(promise: Promise<unknown>): void {
  try {
    waitUntil(promise.catch(() => {}))
  } catch (err) {
    console.warn(`[api] waitUntil failed: ${err instanceof Error ? err.message : err}`)
  }
}
