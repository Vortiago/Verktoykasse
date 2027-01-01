// The dialog shows live reviews and recent decisions. It keeps no commands, prompts or file contents.
import type { ReviewResult, Trace } from "./reviewer.ts"
import type { ReviewStatus } from "./rpc.ts"
import type { Effect } from "./rules.ts"

const MAX_RECENT = 5
// A server can keep a project open long after its sessions finish.
const MAX_SESSIONS = 50
const PASS = { quick: "Quick", full: "Full" }

interface Running {
  action: string
  time: number
  trace: Trace
}

function outcome(result: ReviewResult, effect: Effect) {
  if ("ask" in result) return result.ask
  if ("failure" in result) {
    if (result.detail === "Timed out" && result.steps.at(-1)?.backup) return "Backup timed out"
    return result.detail ?? "No verdict"
  }
  if (effect === "ask") return "Repeated denials"
  if ("risk" in result.verdict) return `${result.verdict.risk} risk · ${result.verdict.authorization} authorisation`
}

function evidence(steps: Trace["steps"]) {
  let files = 0
  let folders = 0
  let unavailable = 0
  let lookups = 0
  for (const step of steps) {
    files += step.files ?? 0
    unavailable += step.unavailable ?? 0
    if (step.tool === "list_files") folders++
    if (step.tool === "get_evidence") lookups++
  }
  return [
    files && `${files} file${files === 1 ? "" : "s"} requested`,
    folders && `${folders} folder listing${folders === 1 ? "" : "s"}`,
    unavailable && `${unavailable} unavailable`,
    lookups && `${lookups} session lookup${lookups === 1 ? "" : "s"}`,
  ]
}

/** Older log formats can have other stages. Only known names belong in the report. */
export function reviewPath(steps: readonly { stage: string; backup?: true }[]) {
  const passes = new Set<string>()
  for (const step of steps) {
    if (step?.stage !== "quick" && step?.stage !== "full") return
    passes.add(step.backup ? "Backup" : PASS[step.stage])
  }
  return [...passes].join(" → ")
}

function escalation(steps: Trace["steps"], result?: ReviewResult) {
  const timeout = steps.find((step) => step.escalation === "timed out")
  if (timeout) return `${PASS[timeout.stage]} timed out`
  const quick = steps[0]?.stage === "quick" && steps[0].escalation
  if (quick === "flagged") return result ? undefined : "Quick pass requested a closer look"
  if (quick) return `Quick pass: ${quick}`
}

function summary({ action, time, trace }: Running, ms: number, effect?: Effect, result?: ReviewResult): ReviewStatus {
  const { steps, direct } = trace
  const passes = reviewPath(steps) || (effect ? "Local check" : "Preparing")
  const detail = [
    direct, escalation(steps, result),
    effect && result && outcome(result, effect),
    ...evidence(steps),
  ].filter(Boolean).join(" · ")
  return { action, time, ms, passes, detail, ...(effect && { effect }) }
}

export function reviewActivity() {
  const running = new Map<string, Set<Running>>()
  const recent = new Map<string, ReviewStatus[]>()
  function start(sessionID: string, action: string, time: number) {
    const calls = running.get(sessionID) ?? new Set<Running>()
    const call: Running = { action, time, trace: { steps: [] } }
    calls.add(call)
    running.set(sessionID, calls)
    return {
      trace: call.trace,
      finish(result: ReviewResult, effect: Effect, ms: number) {
        if (running.get(sessionID) !== calls || !calls.delete(call)) return
        if (!calls.size) running.delete(sessionID)
        const history = recent.get(sessionID) ?? []
        history.unshift(summary(call, ms, effect, result))
        if (history.length > MAX_RECENT) history.pop()
        recent.delete(sessionID)
        recent.set(sessionID, history)
        if (recent.size > MAX_SESSIONS) recent.delete(recent.keys().next().value!)
      },
    }
  }
  function list(sessionID: string): ReviewStatus[] {
    const now = Date.now()
    const active = Array.from(running.get(sessionID) ?? [], (call) => summary(call, now - call.time))
    return active.concat(recent.get(sessionID) ?? [])
  }
  function forget(sessionID: string) {
    running.delete(sessionID)
    recent.delete(sessionID)
  }
  return { start, list, forget }
}
