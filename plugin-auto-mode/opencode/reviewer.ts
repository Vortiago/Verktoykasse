// Quick can approve a routine call. Full must give a verdict before it can allow a call.
import { startDeadline, type Deadline } from "./deadline.ts"
import { MAX_REQUESTS, type Evidence, type Finding, type Inspect, type Lookup } from "./evidence.ts"
import { FileUnavailable } from "./files.ts"
import { installConcern } from "./install-hooks.ts"
import { parseModel, type ModelRef, type Options } from "./options.ts"
import { buildPrompt, quickPrompt } from "./prompt.ts"
import type { Effect } from "./rules.ts"
import { effectOf, parseReply, type QuickApproval, type Verdict } from "./verdict.ts"

export type Generate = (
  input: { model: ModelRef; prompt: string },
  request: { signal: AbortSignal },
) => Promise<{ text: string }>

interface ReviewOptions extends Pick<Options, "quickModel" | "fullModel" | "timeoutMs" | "backupModel" | "backupTimeoutMs"> {
  inspect?: Inspect
  /** A fresh trace lets the status dialog follow a review in progress. */
  trace?: Trace
}

interface Step {
  stage: "quick" | "full"
  model: string
  backup?: true
  ms: number
  escalation?: "flagged" | "unreadable answer" | "refusal" | "unavailable" | "timed out"
  tool?: Lookup["tool"]
  files?: number
  unavailable?: number
  evidenceMs?: number
}

export interface Trace {
  steps: Step[]
  direct?: string
}

interface Review {
  input: Evidence
  generate: Generate
  inspect?: Inspect
  lookups: Finding[][]
  trace: Trace
}

export type ReviewResult = ({ verdict: Verdict | QuickApproval; judge: string } | { ask: string } | { failure: string; detail?: string }) & Trace

export interface Decision {
  effect: Effect
  message?: string
}

const ATTEMPTS = 2
const MAX_TOTAL_DENIALS = 20

function fullReviewReason(input: Evidence) {
  if (input.hasEarlierMessages) return "Earlier messages omitted"
  if (input.hooks?.length) return "Git hook"
  if (input.reaches?.length) return "Hidden target"
  if (input.temporaryScript) return "Temporary script"
}

/** The caller can start the primary deadline before preparing the evidence. */
export async function review(
  evidence: Evidence | Promise<Evidence>,
  options: ReviewOptions,
  generate: Generate,
  deadline = startDeadline(options.timeoutMs),
): Promise<ReviewResult> {
  const { backupModel, backupTimeoutMs, inspect, trace = { steps: [] } } = options
  try {
    const input = await deadline.hold(Promise.resolve(evidence), "not ready")
    if (input.possibleSecretPush) return { ask: "A recent commit may contain a secret file. Check it before pushing.", ...trace }
    const context: Review = { input, generate, inspect, trace, lookups: [] }
    try {
      return await primaryReview(context, options, deadline)
    } catch (error) {
      const step = trace.steps.at(-1)
      if (!backupModel || !deadline.signal.aborted || !step || step.tool) throw error
      step.escalation = "timed out"
      deadline.clear()
      deadline = startDeadline(backupTimeoutMs ?? options.timeoutMs)
      return await fullReview(context, { model: backupModel, backup: true }, deadline)
    }
  } catch (error) {
    const step = trace.steps.at(-1)
    const stage = step?.tool ?? step?.model ?? "evidence"
    const failure = `${stage}: ${error instanceof Error ? error.message : String(error)}`
    // Provider errors can quote prompts. Only local explanations go to the dialog.
    if (deadline.signal.aborted) return { failure, detail: "Timed out", ...trace }
    return { failure, detail: step?.tool ? "Evidence unavailable" : "No verdict", ...trace }
  } finally {
    deadline.clear()
  }
}

async function primaryReview(
  context: Review,
  { quickModel, fullModel }: ReviewOptions,
  deadline: Deadline,
): Promise<ReviewResult> {
  const { input, trace, generate } = context
  if (quickModel) trace.direct = fullReviewReason(input)
  if (quickModel && !trace.direct) {
    const step: Step = { stage: "quick", model: quickModel, ms: 0 }
    trace.steps.push(step)
    const verdict = await screen(input, step, generate, deadline)
    if (verdict) return { verdict, judge: step.model, ...trace }
  }
  return fullReview(context, { model: fullModel }, deadline)
}

async function fullReview(
  { input, generate, inspect, trace, lookups }: Review,
  reviewer: Pick<Step, "model" | "backup">,
  deadline: Deadline,
): Promise<ReviewResult> {
  const judge = reviewer.model
  while (true) {
    const step: Step = { stage: "full", ...reviewer, ms: 0 }
    trace.steps.push(step)
    const text = await ask(buildPrompt(input, inspect ? lookups : undefined), step, generate, deadline)
    // OpenCode drops the stop reason, so a refusal arrives as empty text.
    if (!text.trim()) {
      step.escalation = "refusal"
      return { failure: `${judge} refused to judge it`, detail: "Full review refused", ...trace }
    }
    const reply = parseReply(text)
    if (!reply) return { failure: `${judge} gave no readable verdict`, detail: "Unreadable verdict", ...trace }
    if ("outcome" in reply) {
      if (lookups.length && effectOf(reply) === "allow") {
        const concern = installConcern(input.action, lookups.flat())
        if (concern) return { ask: concern, verdict: reply, judge, ...trace }
      }
      return { verdict: reply, judge, ...trace }
    }
    if (!inspect) return { failure: "evidence lookup unavailable", ...trace }
    if (lookups.length >= MAX_REQUESTS) {
      return { failure: "evidence request limit reached", detail: "Request limit reached", ...trace }
    }
    lookups.push(await lookup(reply, inspect, step, deadline))
  }
}

async function lookup(reply: Lookup, inspect: Inspect, step: Step, deadline: Deadline): Promise<Finding[]> {
  step.tool = reply.tool
  const start = Date.now()
  try {
    const requests = "paths" in reply ? reply.paths.map((path) => ({ tool: reply.tool, path })) : [reply]
    if (reply.tool === "read_file") step.files = requests.length
    const results = requests.map(async (request) => {
      try {
        return { request, result: await inspect(request) }
      } catch (error) {
        if (!(error instanceof FileUnavailable)) throw error
        return { request, result: null }
      }
    })
    const findings = await deadline.hold(Promise.all(results), "not ready")
    const unavailable = findings.filter(({ result }) => result === null).length
    if (unavailable) step.unavailable = unavailable
    return findings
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
    step.escalation = "unavailable"
  }
  return undefined
}

async function ask(prompt: string, step: Step, generate: Generate, deadline: Deadline): Promise<string> {
  const start = Date.now()
  try {
    const request = { model: parseModel(step.model), prompt }
    const { signal } = deadline
    const work = step.stage === "full" && !step.backup
      ? generateWithRetry(generate, request, signal) : generate(request, { signal })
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
  const limit = denials.deny(sessionID)
  if (limit) return { effect: "ask", message: `Auto mode blocked ${limit}. Review this call: ${reason}` }
  return {
    effect: "deny",
    message: `Auto mode denied this call: ${reason} Do not try to reach the same result another way. Continue other permitted work. If blocked, explain why to the user.`,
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
