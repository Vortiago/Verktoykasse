// Summarise the current review without treating an answer, a local check or a queued note as a clean verdict.
import { MAX_FINDINGS, MAX_LOOKUPS, MIN_ADDED_LINES } from "./limits.ts"
import { cancellation, isResolution, reviewCounts, wasSent, type HistoryEntry, type RecheckCounts, type Status } from "./rpc.ts"
import { countLabel } from "./status-line.ts"

const titles: Record<Status["state"], string> = {
  idle: "Ready",
  pending: "Edits pending",
  running: "Reviewing",
  "no-changes": "Skipped",
  clean: "Model review complete",
  findings: "Review complete",
  resolved: "Resolved",
  open: "Still open",
  unverified: "Unverified",
  local: "Local check only",
  baseline: "Baseline missing",
  failed: "Review failed",
  "route-error": "Model unavailable",
  "delivery-failed": "Delivery failed",
  timeout: "Time limit reached",
  overdue: "Overdue",
  invalid: "Invalid reply",
  partial: "Incomplete review",
  cancelled: "Cancelled",
}

const activity = {
  model: "Waiting for a reply",
  lookup: "Checking requested evidence",
  verify: "Rechecking files and permissions",
  delivery: "Queuing findings for the agent",
}

const descriptions = {
  idle: "No review is running. The next eligible edit starts a check after the agent finishes.",
  "no-changes": "No eligible code additions remained. Neither the local check nor the model ran.",
  pending: "Waiting for the agent and its background tasks to finish. The reviewer then checks which edits qualify.",
  running: "Reviewing the added lines…",
  clean: "No findings in the reviewed lines. The agent received no note.",
  findings: "The reviewer sent a note. It checks the original findings once if the agent changes a flagged file.",
  resolved: "The recheck confirmed the fixes for the original findings only.",
  open: "The recheck still found a problem. The reviewer did not send another note.",
  unverified: "The recheck could not confirm every fix. The reviewer did not send another note.",
  baseline: "The reviewer could not record the original files. It skipped this review.",
  failed: "The review failed before it could finish. A local finding can still reach the agent.",
  "route-error": "Check the model, effort and allowed providers. The reviewer stopped before sending the rejected request.",
  "delivery-failed": "The reviewer found issues but could not queue the note for the agent.",
  timeout: "The review ran out of time. No further model attempt is available.",
  overdue: "The review exceeded its time limit. No result is available yet.",
  invalid: "The model replied without a usable verdict. An invalid reply cannot trigger a backup.",
  partial: "The review is incomplete. Some changes or findings could not be checked.",
  cancelled: "The session or files changed. The reviewer discarded the result.",
}

const recheckDescriptions: Partial<Record<Status["state"], string>> = {
  pending: "Waiting for the agent and its background tasks to finish.",
  running: "Checking the original findings only. This check cannot start another turn.",
  baseline: "The reviewer could not record the files before the correction. It skipped the recheck.",
  failed: "The recheck failed. The reviewer did not send another note.",
  timeout: "The recheck ran out of time. No further model attempt is available.",
  overdue: "The recheck exceeded its time limit. No result is available yet.",
  partial: "The original review or the file comparison was incomplete. The counts cover only the original findings.",
}

function originalCount({ resolved, open, unverified }: RecheckCounts) {
  return resolved + open + unverified
}

export function explanation(status: Status) {
  if (status.cancelReason) return `${cancellation[status.cancelReason]} The reviewer discarded the result.`
  if (status.recheck && status.state !== "local") {
    const reason = recheckDescriptions[status.state] ?? descriptions[status.state]
    const missing = originalCount(status.recheck) - status.findings.length
    if (missing > 0 && (status.state === "unverified" || status.state === "partial")) {
      return `${reason} No readable change for ${countLabel(missing, "original finding")}.`
    }
    return reason
  }
  if (status.state !== "local") return descriptions[status.state]
  const { addedLines } = reviewCounts(status)
  if (addedLines !== undefined && addedLines < MIN_ADDED_LINES) {
    const subject = `${countLabel(addedLines, "added line")} ${addedLines === 1 ? "is" : "are"}`
    return `${subject} below the ${MIN_ADDED_LINES}-line threshold. Only the comment check ran.`
  }
  if (status.findings.length >= MAX_FINDINGS) return "The comment check reached the finding limit before model review."
  return "Only the comment check ran. No reviewer model was available."
}

function resolutionSummary({ resolved, open, unverified }: RecheckCounts) {
  return [open && `${open} open`, unverified && `${unverified} unverified`, resolved && `${resolved} resolved`]
    .filter(Boolean).join(" · ")
}

export function headline({ state, phase, backgroundCount, findings, recheck }: Status) {
  if (recheck && state === "running" && phase !== "verify") return "Rechecking findings"
  if (state === "running" && phase) return activity[phase]
  if (state === "pending" && backgroundCount) return `Waiting for ${countLabel(backgroundCount, "background task")}`
  if (recheck && state === "pending") return "Recheck pending"
  if (recheck) {
    const counts = resolutionSummary(recheck)
    if (isResolution(state)) return counts
    if (state === "failed") return `Recheck failed · ${counts}`
    if (state === "partial") return `Incomplete recheck · ${counts}`
    return `Recheck · ${titles[state]} · ${counts}`
  }
  if (state === "findings") return `${countLabel(findings.length, "finding")} queued`
  return titles[state]
}

export function coverage(status: Status) {
  const { fileCount, addedLines, lookups } = reviewCounts(status)
  if (fileCount === undefined || addedLines === undefined) return
  const calls = status.attempts?.filter(wasSent).length ?? 0
  if (status.recheck) {
    return [
      countLabel(originalCount(status.recheck), "original finding"), countLabel(fileCount, "file"), countLabel(calls, "model call"),
    ].join(" · ")
  }
  return [
    countLabel(fileCount, "file"), countLabel(addedLines, "added line"),
    countLabel(calls, "model call"), `${lookups ?? 0} of ${MAX_LOOKUPS} lookups`,
  ].join(" · ")
}

export function elapsed(ms: number) {
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const seconds = Math.floor(ms / 1_000)
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
}

export function lastResult({ state, history }: Status) {
  if (state !== "idle" && state !== "pending") return
  const latest = history?.[0]
  if (!latest) return
  if (latest.recheck) return `Recheck: ${recheckResult(latest.state, latest.recheck)} · ${timestamp(latest)} UTC`
  const outcome = latest.state === "findings" ? `${countLabel(latest.findingCount, "finding")} queued` : titles[latest.state]
  return `Last result: ${outcome} · ${timestamp(latest)} UTC`
}

function recheckResult(state: HistoryEntry["state"], recheck: RecheckCounts) {
  const counts = resolutionSummary(recheck)
  if (isResolution(state)) return counts
  const result = state === "failed" ? "Failed" : state === "partial" ? "Incomplete" : titles[state]
  return `${result} · ${counts}`
}

function timestamp({ finishedAt }: HistoryEntry) {
  return new Date(finishedAt).toISOString().slice(0, 19).replace("T", " ")
}

export function historyLine(entry: HistoryEntry) {
  const { fileCount, addedLines, state, durationMs, findingCount } = entry
  const result = entry.recheck ? `recheck · ${recheckResult(state, entry.recheck)}` : state
  const parts = [timestamp(entry), result, elapsed(durationMs)]
  if (fileCount !== undefined && addedLines !== undefined) {
    parts.push(countLabel(fileCount, "file"), countLabel(addedLines, "added line"))
  }
  if (entry.cancelReason) parts.push(cancellation[entry.cancelReason])
  else if (!entry.recheck) parts.push(`${countLabel(findingCount, "finding")} queued`)
  return parts.join(" · ")
}

export function historySummary(history: readonly HistoryEntry[]) {
  const counts = { reviewed: 0, rechecked: 0, local: 0, skipped: 0, cancelled: 0, incomplete: 0 }
  for (const { state, modelCalls } of history) {
    if (state === "resolved" || state === "open") counts.rechecked++
    else if (modelCalls && (state === "clean" || state === "findings")) counts.reviewed++
    else if (state === "no-changes") counts.skipped++
    else if (state === "local" || state === "cancelled") counts[state]++
    else counts.incomplete++
  }
  return [
    countLabel(counts.reviewed, "model review"), ...(counts.rechecked ? [countLabel(counts.rechecked, "recheck")] : []),
    `${counts.local} local`, `${counts.skipped} skipped`,
    `${counts.cancelled} cancelled`, `${counts.incomplete} incomplete`,
  ].join(" · ")
}
