// One time limit for all the steps of a review, so that no slow step can hold a call for ever.

export interface Deadline {
  /** Aborts when the time is up. */
  signal: AbortSignal
  /** Settles as `work` does, or rejects with `failure` when the time is up, even if `work` never ends. */
  hold<T>(work: Promise<T>, failure: string): Promise<T>
  /** The caller clears the deadline when the work is done. */
  clear(): void
}

export function startDeadline(timeoutMs: number): Deadline {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<void>((expire) => {
    timer = setTimeout(() => {
      // First, so that the message names the deadline and not the abort it causes.
      expire()
      controller.abort()
    }, timeoutMs)
  })
  return {
    signal: controller.signal,
    hold: (work, failure) => {
      const expired = expiry.then((): never => {
        throw new Error(`${failure} within ${timeoutMs} ms`)
      })
      return Promise.race([work, expired])
    },
    clear: () => clearTimeout(timer),
  }
}
