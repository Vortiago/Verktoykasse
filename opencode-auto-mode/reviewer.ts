// Asks the model for a verdict and turns the result into a decision. Every path without a readable
// verdict ends in a question to the user, never in an allowed call.
import { startDeadline, type Deadline } from "./deadline.ts"
import { MAX_REQUESTS, type Evidence, type EvidenceRequest, type Finding, type Inspect } from "./evidence.ts"
import { installConcern } from "./install-hooks.ts"
import { parseModel, type ModelRef, type Options } from "./options.ts"
import { buildPrompt, quickPrompt } from "./prompt.ts"
import type { Effect } from "./rules.ts"
import { effectOf, parseReply, type QuickApproval, type Verdict } from "./verdict.ts"

export type Generate = (
  input: { model: ModelRef; prompt: string },
  request: { signal: AbortSignal },
) => Promise<{ text: string }>

interface ReviewOptions extends Pick<Options, "model" | "fallbackModel" | "timeoutMs"> {
  quickPass?: boolean
  inspect?: Inspect
}

interface Step {
  stage: "quick" | "main" | "fallback"
  model: string
  ms: number
  escalation?: string
  tool?: EvidenceRequest["tool"]
  evidenceMs?: number
}

interface Trace {
  steps: Step[]
  refusedBy?: string[]
}

export type ReviewResult = ({ verdict: Verdict | QuickApproval; judge: string } | { ask: string } | { failure: string }) & Trace

export interface Decision {
  effect: Effect
  message?: string
}

const ATTEMPTS = 2
const MAX_TOTAL_DENIALS = 20

/** Clears the deadline, which can start before the review so that it also covers the evidence. */
export async function review(
  evidence: Evidence | Promise<Evidence>,
  { model, quickPass, fallbackModel, timeoutMs, inspect }: ReviewOptions,
  generate: Generate,
  deadline = startDeadline(timeoutMs),
): Promise<ReviewResult> {
  const trace: Trace = { steps: [] }
  const findings: Finding[] = []
  let stage = "evidence"
  try {
    const input = await deadline.hold(Promise.resolve(evidence), "not ready")
    if (input.possibleSecretPush) return { ask: "A recent commit may contain a secret file. Check it before pushing.", ...trace }
    if (input.installManifests === null) return { ask: "Auto mode cannot identify the working folder for this npm install.", ...trace }
    const needsEvidence = input.hasEarlierMessages || input.hooks?.length || input.reaches?.length || input.temporaryScript || input.installManifests
    if (quickPass && !needsEvidence) {
      stage = model
      const step: Step = { stage: "quick", model, ms: 0 }
      trace.steps.push(step)
      const verdict = await screen(input, step, generate, deadline)
      if (verdict) return { verdict, judge: model, ...trace }
    }

    let judge = model
    while (true) {
      stage = judge
      const step: Step = { stage: judge === model ? "main" : "fallback", model: judge, ms: 0 }
      trace.steps.push(step)
      const text = await ask(buildPrompt(input, inspect ? findings : undefined), step, generate, deadline)
      // OpenCode drops the stop reason, so a refusal arrives as empty text.
      if (!text.trim()) {
        trace.refusedBy = [...(trace.refusedBy ?? []), judge]
        if (!fallbackModel || judge === fallbackModel) {
          return { failure: `${trace.refusedBy.join(" and ")} refused to judge it`, ...trace }
        }
        step.escalation = "refusal"
        judge = fallbackModel
        continue
      }
      const reply = parseReply(text)
      if (!reply) return { failure: `${judge} gave no readable verdict`, ...trace }
      if ("outcome" in reply) {
        if (input.installManifests && effectOf(reply) === "allow") {
          const concern = installConcern(input.installManifests, findings)
          if (concern) return { ask: concern, ...trace }
        }
        return { verdict: reply, judge, ...trace }
      }
      if (!inspect) return { failure: "evidence lookup unavailable", ...trace }
      if (findings.length >= MAX_REQUESTS) return { failure: "evidence request limit reached", ...trace }
      stage = reply.tool
      findings.push(await lookup(reply, inspect, step, deadline))
    }
  } catch (error) {
    return { failure: `${stage}: ${error instanceof Error ? error.message : String(error)}`, ...trace }
  } finally {
    deadline.clear()
  }
}

async function lookup(request: EvidenceRequest, inspect: Inspect, step: Step, deadline: Deadline): Promise<Finding> {
  step.tool = request.tool
  const start = Date.now()
  try {
    return { request, result: await deadline.hold(inspect(request), "not ready") }
  } finally {
    step.evidenceMs = Date.now() - start
  }
}

async function screen(input: Evidence, step: Step, generate: Generate, deadline: Deadline): Promise<QuickApproval | undefined> {
  try {
    const answer = (await ask(quickPrompt(input), step, generate, deadline)).trim()
    if (answer === "no") return { outcome: "allow", reason: "Quick pass found no reason to block." }
    step.escalation = answer === "yes" ? "flagged" : answer ? "unreadable answer" : "refusal"
  } catch (error) {
    if (deadline.signal.aborted) throw error
    step.escalation = "quick pass unavailable"
  }
  return undefined
}

async function ask(prompt: string, step: Step, generate: Generate, deadline: Deadline): Promise<string> {
  const start = Date.now()
  try {
    const request = { model: parseModel(step.model), prompt }
    const { signal } = deadline
    const work = step.stage === "quick" ? generate(request, { signal }) : generateWithRetry(generate, request, signal)
    return (await deadline.hold(work, "no answer")).text
  } finally {
    step.ms = Date.now() - start
  }
}

export function decisionFor(result: ReviewResult, sessionID: string, denials: DenialCounter): Decision {
  if ("ask" in result) return { effect: "ask", message: result.ask }
  if ("failure" in result) {
    return { effect: "ask", message: `Auto mode could not review this call (${result.failure}).` }
  }
  const { reason } = result.verdict
  if (effectOf(result.verdict) === "allow") {
    denials.allow(sessionID)
    return { effect: "allow" }
  }
  const refusal = result.refusedBy ? ` (${result.refusedBy.join(" and ")} refused to judge it, so ${result.judge} did.)` : ""
  const limit = denials.deny(sessionID)
  if (limit) return { effect: "ask", message: `Auto mode blocked ${limit}. Review this call: ${reason}${refusal}` }
  return {
    effect: "deny",
    message: `Auto mode denied this call: ${reason}${refusal} Do not try to reach the same result another way. Use a safer step or explain the block to the user.`,
  }
}

export interface DenialCounter {
  /** Returns the limit that triggered a permission prompt. */
  deny(sessionID: string): string | undefined
  allow(sessionID: string): void
  forget(sessionID: string): void
}

export function createDenialCounter(consecutiveLimit: number): DenialCounter {
  const denials = new Map<string, { consecutive: number; total: number }>()
  return {
    deny(sessionID) {
      const count = denials.get(sessionID) ?? { consecutive: 0, total: 0 }
      if (++count.total >= MAX_TOTAL_DENIALS) {
        denials.delete(sessionID)
        return `${count.total} calls in this session`
      }
      denials.set(sessionID, count)
      if (++count.consecutive < consecutiveLimit) return
      count.consecutive = 0
      return `${consecutiveLimit} calls in a row`
    },
    allow(sessionID) {
      const count = denials.get(sessionID)
      if (count) count.consecutive = 0
    },
    forget(sessionID) {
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
