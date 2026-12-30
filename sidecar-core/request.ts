// Release the caller at cancellation even if the underlying operation ignores the signal.
export async function runRequest<T>(signal: AbortSignal, request: () => Promise<T>, problem?: string) {
  signal.throwIfAborted()
  let rejectOnAbort: (reason: unknown) => void
  const cancelled = new Promise<never>((_, reject) => { rejectOnAbort = reject })
  const cancel = () => rejectOnAbort(signal.reason)
  signal.addEventListener("abort", cancel)
  try {
    return await Promise.race([request(), cancelled])
  } catch (cause) {
    if (!problem) throw cause
    throw new Error(problem, { cause })
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}
