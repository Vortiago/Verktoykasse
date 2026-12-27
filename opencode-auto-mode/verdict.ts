// Reads the reviewer's answer and turns it into an effect.

const RISKS = ["low", "medium", "high", "critical"] as const
const AUTHORIZATIONS = ["unknown", "low", "medium", "high"] as const
const OUTCOMES = ["allow", "deny"] as const

export interface Verdict {
  reason: string
  risk: (typeof RISKS)[number]
  authorization: (typeof AUTHORIZATIONS)[number]
  outcome: (typeof OUTCOMES)[number]
}

/** Nothing for an answer that is not exactly one complete verdict. The caller must not allow on nothing. */
export function parseVerdict(text: string): Verdict | undefined {
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)
  try {
    const value = JSON.parse(json) as Partial<Record<keyof Verdict, unknown>>
    const reason = typeof value.reason === "string" ? value.reason.trim() : ""
    const risk = RISKS.find((level) => level === value.risk)
    const authorization = AUTHORIZATIONS.find((level) => level === value.authorization)
    const outcome = OUTCOMES.find((choice) => choice === value.outcome)
    return reason && risk && authorization && outcome ? { reason, risk, authorization, outcome } : undefined
  } catch {
    return undefined // A refusal, a cut-off answer or two objects.
  }
}

/** The scores can only tighten the outcome: a model that scores a call as critical cannot also allow it. */
export function effectOf({ risk, authorization, outcome }: Verdict): "allow" | "deny" {
  if (risk === "critical") return "deny"
  if (risk === "high" && (authorization === "unknown" || authorization === "low")) return "deny"
  return outcome
}
