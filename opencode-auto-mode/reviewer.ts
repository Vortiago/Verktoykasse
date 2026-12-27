// Asks the model for a verdict and turns the result into a decision. Every path without a readable
// verdict ends in a question to the user, never in an allowed call.
import { startDeadline } from "./deadline.ts"
import type { Evidence } from "./evidence.ts"
import { parseModel, type ModelRef, type Options } from "./options.ts"
import { buildPrompt } from "./prompt.ts"
import type { Effect } from "./rules.ts"
import { effectOf, parseVerdict, type Verdict } from "./verdict.ts"

export type Generate = (
  input: { model: ModelRef; prompt: string },
  request: { signal: AbortSignal },
) => Promise<{ text: string }>

/** `refusedBy` names the models that refused before this result. */
export type ReviewResult = ({ verdict: Verdict; judge: string } | { failure: string }) & { refusedBy?: string[] }

export interface Decision {
  effect: Effect
  message?: string
}

const ATTEMPTS = 2

/** Clears the deadline, which can start before the review so that it also covers the evidence. */
export async function review(
  evidence: Evidence | Promise<Evidence>,
  { model, fallbackModel, timeoutMs }: Pick<Options, "model" | "fallbackModel" | "timeoutMs">,
  generate: Generate,
  deadline = startDeadline(timeoutMs),
): Promise<ReviewResult> {
  let step = "evidence"
  const refusedBy: string[] = []
  try {
    const prompt = buildPrompt(await deadline.hold(Promise.resolve(evidence), "not ready"))
    for (const judge of new Set([model, fallbackModel ?? model])) {
      step = judge
      const request = { model: parseModel(judge), prompt }
      const { text } = await deadline.hold(generateWithRetry(generate, request, deadline.signal), "no answer")
      // OpenCode's generate call drops the stop reason, so a refusal arrives as an empty text.
      if (!text.trim()) {
        refusedBy.push(judge)
        continue
      }
      const verdict = parseVerdict(text)
      const result = verdict ? { verdict, judge } : { failure: `${judge} gave no readable verdict` }
      return refusedBy.length > 0 ? { ...result, refusedBy } : result
    }
    return { failure: `${refusedBy.join(" and ")} refused to judge it`, refusedBy }
  } catch (error) {
    return { failure: `${step}: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    deadline.clear()
  }
}

export function decisionFor(result: ReviewResult, sessionID: string, denials: DenialCounter): Decision {
  if ("failure" in result) {
    return { effect: "ask", message: `Auto mode could not review this call (${result.failure}).` }
  }
  const { reason } = result.verdict
  if (effectOf(result.verdict) === "allow") {
    denials.reset(sessionID)
    return { effect: "allow" }
  }
  if (denials.deny(sessionID)) {
    return { effect: "ask", message: `Auto mode denied several calls in a row. The last reason: ${reason}` }
  }
  const refusal = result.refusedBy ? ` (${result.refusedBy.join(" and ")} refused to judge it, so ${result.judge} did.)` : ""
  return {
    effect: "deny",
    message: `Auto mode denied this call: ${reason}${refusal} Do not try to reach the same result another way. Use a safer step, or ask the user to approve this exact action.`,
  }
}

export interface DenialCounter {
  /** Counts a denial. True when the limit is reached, which also starts the count again. */
  deny(sessionID: string): boolean
  reset(sessionID: string): void
}

export function createDenialCounter(limit: number): DenialCounter {
  const denials = new Map<string, number>()
  return {
    deny(sessionID) {
      const count = (denials.get(sessionID) ?? 0) + 1
      if (count < limit) denials.set(sessionID, count)
      else denials.delete(sessionID)
      return count >= limit
    },
    reset(sessionID) {
      denials.delete(sessionID)
    },
  }
}

async function generateWithRetry(
  generate: Generate,
  request: Parameters<Generate>[0],
  signal: AbortSignal,
): Promise<{ text: string }> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await generate(request, { signal })
    } catch (error) {
      if (attempt >= ATTEMPTS || signal.aborted) throw error
    }
  }
}
