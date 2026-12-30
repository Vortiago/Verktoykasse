// canonical source: sidecar-core/request.ts@854d48e sha256:4b78ca0bdced0f473ec543fbb5f3cf6370fe8c4fed5c97bc67a2542b0d240cd2 - @generated vendored copy, do not edit here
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
