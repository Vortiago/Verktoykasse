// canonical source: sidecar-core/model-run.ts@e86404f sha256:3c96939d6a17ffc76a07b63a940760fefd120a37589bc3d24dd5ce9b3db3f346 - @generated vendored copy, do not edit here
// One run owns its selected model and budget across follow-up requests.
import { within } from "./deadline.ts"
import { modelAt, modelName, type Model, type Profile } from "./model-profile.ts"

export type Attempt = {
  tier: number
  model: string
  window?: number
  reason: "primary" | "timeout" | "follow-up"
  outcome: "running" | "answered" | "timeout" | "failed" | "cancelled" | "blocked" | "incompatible"
  durationMs: number
  inputTokens?: number
  outputTokens?: number
}

type Available = {
  id: string
  providerID: string
  type?: string
  enabled: boolean
  variants: readonly { id: string }[]
  capabilities: { input: readonly string[], output: readonly string[] }
}

export type RunOptions = {
  signal: AbortSignal
  session?: Model
  capability: "text" | "decision"
  models: (signal: AbortSignal) => Promise<readonly Available[]>
  onAttempt?: (attempt: Attempt) => void
}

export class RouteError extends Error {}

function supports(model: Model, capability: RunOptions["capability"], available: readonly Available[]) {
  const entry = available.find(item => item.providerID === model.providerID && item.id === model.id)
  if (!entry?.enabled || !entry.capabilities.input.includes("text")) return false
  if (model.variant && !entry.variants.some(variant => variant.id === model.variant)) return false
  if (capability === "decision") return entry.type === "decision"
  return (entry.type ?? "chat") === "chat" && entry.capabilities.output.includes("text")
}

function usageOf(result: unknown) {
  const usage = (result as { tokens?: { input?: number, output?: number } } | null)?.tokens
  const tokens: Pick<Attempt, "inputTokens" | "outputTokens"> = {}
  const { input, output } = usage ?? {}
  if (input !== undefined && Number.isSafeInteger(input) && input >= 0) tokens.inputTokens = input
  if (output !== undefined && Number.isSafeInteger(output) && output >= 0) tokens.outputTokens = output
  return tokens
}

export function modelRun(profile: Profile, { signal, session, onAttempt, models, capability }: RunOptions) {
  const tiers = [profile.primary, ...profile.backups]
  let tier = 0
  let selected = modelAt(tiers[tier], session)
  let deadline = performance.now() + tiers[tier].timeoutMs
  let reason: Attempt["reason"] = "primary"

  function remaining() {
    const ms = Math.ceil(deadline - performance.now())
    if (ms <= 0) throw new DOMException("Tier budget exhausted", "TimeoutError")
    return ms
  }

  async function request<T>(send: (model: Model, signal: AbortSignal) => Promise<T>): Promise<T> {
    for (;;) {
      signal.throwIfAborted()
      const { model } = selected
      if (!model) throw new Error("expected a session model")
      const attempt: Attempt = { tier, model: modelName(model), reason, durationMs: 0, outcome: "running" }
      if (selected.window) attempt.window = selected.window
      if (profile.allowedProviders && !profile.allowedProviders.includes(model.providerID)) {
        onAttempt?.({ ...attempt, outcome: "blocked" })
        throw new RouteError("model provider not allowed")
      }
      const available = await inspect(models)
      signal.throwIfAborted()
      if (!supports(model, capability, available)) {
        onAttempt?.({ ...attempt, outcome: "incompatible" })
        throw new RouteError(`model unavailable or incompatible with ${capability} requests`)
      }
      const expired = new DOMException("Model timed out", "TimeoutError")
      const budget = remaining()
      const started = performance.now()
      const duration = () => Math.round(performance.now() - started)
      onAttempt?.(attempt)
      try {
        const reply = await within(signal, budget, requestSignal => send(model, requestSignal), expired)
        signal.throwIfAborted()
        onAttempt?.({ ...attempt, outcome: "answered", durationMs: duration(), ...usageOf(reply) })
        reason = "follow-up"
        return reply
      } catch (error) {
        const outcome = signal.aborted ? "cancelled" : error === expired ? "timeout" : "failed"
        onAttempt?.({ ...attempt, outcome, durationMs: duration() })
        signal.throwIfAborted()
        if (error !== expired) throw error
        if (tier === tiers.length - 1) throw new DOMException("Model route exhausted", "TimeoutError")
        tier++
        reason = "timeout"
        selected = modelAt(tiers[tier])
        deadline = performance.now() + tiers[tier].timeoutMs
      }
    }
  }

  async function inspect<T>(work: (signal: AbortSignal) => Promise<T>) {
    signal.throwIfAborted()
    return within(signal, remaining(), work)
  }

  return { request, inspect }
}
