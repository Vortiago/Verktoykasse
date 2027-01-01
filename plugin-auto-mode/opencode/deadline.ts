// A deadline bounds a group of requests even if a provider ignores cancellation.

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
  const expired = Symbol("expired")
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<typeof expired>((expire) => {
    timer = setTimeout(() => {
      // An abort listener can return an approval synchronously. Settle the race first.
      expire(expired)
      controller.abort()
    }, timeoutMs)
  })
  return {
    signal: controller.signal,
    hold: async (work, failure) => {
      const result = await Promise.race([expiry, work])
      if (result === expired) throw new Error(`${failure} within ${timeoutMs} ms`)
      return result
    },
    clear: () => clearTimeout(timer),
  }
}
