// A review follows the primary model unless the plugin names a separate one.
export interface Model {
  providerID: string
  id: string
  variant?: string
}

// A local model can spend several minutes waiting for other requests.
const DEFAULT_TIMEOUT_MS = 240_000

export function optionsFor(options: Readonly<Record<string, unknown>>) {
  const { model = "session", timeoutMs = DEFAULT_TIMEOUT_MS, history = false } = options
  if (typeof history !== "boolean") {
    throw new Error(`expected history to be true or false, got ${history === null ? "null" : typeof history}`)
  }
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) {
    throw new Error(`expected timeoutMs in the timer range, got ${timeoutMs}`)
  }
  return { timeoutMs, history, model: model === "session" ? undefined : parseModel(model) }
}

function parseModel(name: unknown): Model {
  const match = typeof name === "string" && /^([^/#\s]+)\/([^/#\s]+(?:\/[^/#\s]+)*)(?:#([^/#\s]+))?$/.exec(name)
  if (!match) throw new Error(`expected model "session" or "provider/model#variant", got ${JSON.stringify(name)}`)
  const [, providerID, id, variant] = match
  return variant ? { providerID, id, variant } : { providerID, id }
}
