// A review follows the primary model unless the plugin names a separate one.
import { loadModelProfile } from "../sidecar-core/model-profile.ts"

// A local model can spend several minutes waiting for other requests.
const DEFAULT_TIMEOUT_MS = 240_000
const OPTIONS = ["history", "profile", "model", "timeoutMs", "backups", "schedule", "allowedProviders"]

export function optionsFor(options: Readonly<Record<string, unknown>>) {
  if (Object.keys(options).some(key => !OPTIONS.includes(key))) {
    throw new Error(`unknown reviewer option, expected only ${OPTIONS.join(", ")}`)
  }
  const { history = false } = options
  if (typeof history !== "boolean") {
    throw new Error(`expected history to be true or false, got ${history === null ? "null" : typeof history}`)
  }
  const profile = loadModelProfile(options, { timeoutMs: DEFAULT_TIMEOUT_MS })
  return { history, profile, model: profile.primary.model }
}
