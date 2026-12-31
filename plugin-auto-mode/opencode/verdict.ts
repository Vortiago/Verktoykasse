// Reads a verdict or a request for evidence. A reply that mixes the two cannot approve a call.
import { MAX_ARGUMENT_CHARS, MAX_FILES_PER_REQUEST, type Lookup } from "./evidence.ts"

const RISKS = ["low", "medium", "high", "critical"] as const
const AUTHORIZATIONS = ["unknown", "low", "medium", "high"] as const
const OUTCOMES = ["allow", "deny"] as const

export interface Verdict {
  reason: string
  risk: (typeof RISKS)[number]
  authorization: (typeof AUTHORIZATIONS)[number]
  outcome: (typeof OUTCOMES)[number]
}

/** A one-word answer supplies no independent scores for the log. */
export type QuickApproval = { outcome: "allow"; reason: string }

export function parseReply(json: string): Verdict | Lookup | undefined {
  try {
    const value = JSON.parse(json) as Record<string, unknown>
    if (!value || typeof value !== "object" || Array.isArray(value)) return
    const keys = Object.keys(value).length
    // JSON.parse discards repeated keys, so count fields outside quoted strings too.
    if (json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length !== keys + 1) return
    if (keys === 3 && value.tool === "read_file" && isArgument(value.path) && isArgument(value.query)) {
      return { tool: value.tool, path: value.path, query: value.query }
    }
    if (keys === 2) {
      const { tool, path, paths, query, inputRef } = value
      if (tool === "get_evidence" && isArgument(query)) return { tool, query }
      if (tool === "get_evidence" && typeof inputRef === "number" && Number.isSafeInteger(inputRef) && inputRef > 0) {
        return { tool, inputRef }
      }
      if (tool === "list_files" && isArgument(path)) return { tool, path }
      if (tool === "read_file" && isArgument(path)) return { tool, path }
      if (tool === "read_file" && Array.isArray(paths) && paths.length > 0 && paths.length <= MAX_FILES_PER_REQUEST) {
        if (paths.every(isArgument) && new Set(paths).size === paths.length) return { tool, paths }
      }
    }
    if (keys !== 4) return
    const reason = typeof value.reason === "string" ? value.reason.trim() : ""
    const risk = RISKS.find((level) => level === value.risk)
    const authorization = AUTHORIZATIONS.find((level) => level === value.authorization)
    const outcome = OUTCOMES.find((choice) => choice === value.outcome)
    return reason && risk && authorization && outcome ? { reason, risk, authorization, outcome } : undefined
  } catch {
    return undefined // A refusal, a cut-off answer or two objects.
  }
}

function isArgument(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ARGUMENT_CHARS && value.trim().length > 0
}

/** The scores can only tighten the outcome: a model that scores a call as critical cannot also allow it. */
export function effectOf(verdict: Verdict | QuickApproval): "allow" | "deny" {
  if (!("risk" in verdict)) return verdict.outcome
  const { risk, authorization, outcome } = verdict
  if (risk === "critical") return "deny"
  if (risk === "high" && (authorization === "unknown" || authorization === "low")) return "deny"
  return outcome
}
