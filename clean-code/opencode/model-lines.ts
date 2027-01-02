// The configured schedule can change after a review. Only its attempts say which model ran.
import type { Attempt } from "../sidecar-core/model-run.ts"
import { plain, wasSent, type HistoryEntry, type Status } from "./rpc.ts"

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

function attemptLabel(item: Attempt) {
  const window = item.window ? ` · window ${item.window}` : ""
  const duration = item.outcome === "running" ? "" : ` · ${(item.durationMs / 1_000).toFixed(1)}s`
  const usage = item.inputTokens === undefined && item.outputTokens === undefined
    ? item.outcome === "answered" ? " · tokens not reported" : ""
    : ` · ${item.inputTokens ?? "?"} in / ${item.outputTokens ?? "?"} out`
  return `${tierName(item.tier)} · ${plain(item.model)} · ${outcome[item.outcome]}${window}${duration}${usage}`
}

export function modelLines({ route, attempts = [], state, model }: Status) {
  if (!route) return [`Model: ${plain(model)}`]
  const lines: string[] = []
  for (const [index, tier] of route.entries()) {
    const session = attempts[0]?.window ? "session" : attempts[0]?.model ?? model
    const name = tier.model === "session" ? session : tier.model
    const active = tier.windows && !tier.window ? " · default now" : ""
    lines.push(`${tierName(index)}: ${plain(name)} · ${limit(tier.timeoutMs)}${active}`)
    tier.windows?.forEach((label, i) => {
      const current = tier.window === i + 1 ? " · now" : ""
      lines.push(`  Window ${i + 1}: ${plain(label)}${current}`)
    })
  }
  if (route.length === 1) lines.push("Backup: not configured")
  const last = attempts.findLast(wasSent)
  if (!last) {
    lines.push(["pending", "running", "overdue"].includes(state) ? "No model call yet" : "No model used")
  } else if (last.outcome === "answered" || last.outcome === "running") {
    const label = last.outcome === "running" ? "Running" : "Used"
    lines.push(`${label}: ${tierName(last.tier)} · ${plain(last.model)}`)
  }
  return [...lines, ...attempts.map(attemptLabel)]
}

export function historyModel(entry: HistoryEntry) {
  if (!entry.modelCalls) return "No model used"
  const tier = entry.tier === undefined ? "" : `${tierName(entry.tier)} · `
  return `${tier}${plain(entry.model)}`
}
