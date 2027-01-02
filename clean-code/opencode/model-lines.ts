// The configured schedule can change after a review. Only its attempts say which model ran.
import type { Attempt } from "../sidecar-core/model-run.ts"
import { plain, wasSent, type HistoryEntry, type Status } from "./rpc.ts"
import { elapsed } from "./review-summary.ts"

const outcome: Record<Attempt["outcome"], string> = {
  running: "waiting for a reply",
  answered: "answered",
  timeout: "timed out",
  failed: "failed",
  cancelled: "cancelled",
  blocked: "provider not allowed",
  incompatible: "model or effort unavailable",
}

function tierName(tier: number) {
  return tier === 0 ? "Primary" : `Backup ${tier}`
}

function limit(ms: number) {
  if (ms % 60_000 === 0) return `${ms / 60_000}m`
  if (ms % 1_000 === 0) return `${ms / 1_000}s`
  return `${ms}ms`
}

export function attemptLabel(item: Attempt) {
  const window = item.window ? ` · window ${item.window}` : ""
  const duration = item.outcome === "running" || !wasSent(item) ? "" : ` · ${elapsed(item.durationMs)}`
  const usage = item.inputTokens === undefined && item.outputTokens === undefined
    ? item.outcome === "answered" ? " · tokens not reported" : ""
    : ` · ${item.inputTokens ?? "?"} in / ${item.outputTokens ?? "?"} out`
  return `${tierName(item.tier)} · ${plain(item.model)} · ${outcome[item.outcome]}${window}${duration}${usage}`
}

export function configuredModels({ route, attempts = [], model }: Status) {
  if (!route) return [`Model: ${plain(model)}`]
  const lines: string[] = []
  const session = attempts[0]?.window ? "session" : attempts[0]?.model ?? model
  for (const [index, tier] of route.entries()) {
    const name = tier.model === "session" ? session : tier.model
    const active = tier.windows && !tier.window ? " · default now" : ""
    lines.push(`${tierName(index)}: ${plain(name)} · ${limit(tier.timeoutMs)}${active}`)
    tier.windows?.forEach((label, i) => {
      const current = tier.window === i + 1 ? " · now" : ""
      lines.push(`  Window ${i + 1}: ${plain(label)}${current}`)
    })
  }
  if (route.length === 1) lines.push("Backup: not configured")
  return lines
}

export function actualModel({ route, attempts, state }: Status) {
  if (!route || state === "idle") return
  const last = attempts?.findLast(wasSent)
  if (!last) return ["pending", "running", "overdue"].includes(state) ? "No model call yet" : "No model used"
  const label = last.outcome === "running" ? "Running" : last.outcome === "answered" ? "Used" : "Last request"
  return `${label}: ${tierName(last.tier)} · ${plain(last.model)}`
}

export function modelWait({ route, attempts, callStartedMs, durationMs, recheck }: Status) {
  const call = attempts?.at(-1)
  if (!route || call?.outcome !== "running" || callStartedMs === undefined) return
  const next = route[call.tier + 1] ? `On timeout: ${tierName(call.tier + 1)}` : "No further backup"
  const budget = limit(route[call.tier].timeoutMs)
  const scope = recheck ? "" : " across calls and lookups"
  return `This call: ${elapsed(durationMs - callStartedMs)} · ${budget} limit${scope} · ${next}`
}

export function historyModel(entry: HistoryEntry) {
  if (!entry.modelCalls) return "No model used"
  const tier = entry.tier === undefined ? "" : `${tierName(entry.tier)} · `
  return `${tier}${plain(entry.model)}`
}
