// canonical source: sidecar-core/deadline.ts@e86404f sha256:22bea31e7a8568daed08009260d73377053fc548712bb3b6fdf8ab6cd2498e81 - @generated vendored copy, do not edit here
// A host hook or provider can ignore cancellation. Release the caller even when that work never settles.
export async function within<T>(
  parent: AbortSignal, ms: number, work: (signal: AbortSignal) => Promise<T>,
  expired = new DOMException("Deadline exceeded", "TimeoutError"),
) {
  parent.throwIfAborted()
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(expired), ms)
  const signal = AbortSignal.any([parent, deadline.signal])
  const stopped = Promise.withResolvers<never>()
  const abort = () => stopped.reject(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  try {
    return await Promise.race([work(signal), stopped.promise])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
  }
}
