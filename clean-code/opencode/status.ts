// Keep one review per session in memory. A late completion cannot replace a newer review.
import type { Context } from "@opencode/plugin/promise/plugin"
import { within } from "../sidecar-core/deadline.ts"
import { reviewHistory } from "./history.ts"
import { describeRoute, modelName, type Model, type Profile } from "../sidecar-core/model-profile.ts"
import type { Attempt } from "../sidecar-core/model-run.ts"
import { eligible } from "./permissions.ts"
import { ReviewRPC, reviewCounts, wasSent, type CancelReason, type Outcome, type Status } from "./rpc.ts"

// Sessions can remain unarchived for the lifetime of the server.
const MAX_RESULTS = 64
// History must not hold up live details for more than one tick of the review clock.
const HISTORY_TIMEOUT_MS = 1_000

export type Finish = (state: Outcome, findings?: Status["findings"], cancelReason?: CancelReason) => void
type Active = { sessionID: string, status: Status, started?: number }

type Options = { model?: Model, timeoutMs: number, history: boolean, profile: Profile }
type Check = { model?: Model, originalCount?: number }

function recheckCounts(total?: number, findings: Status["findings"] = []) {
  if (!total) return {}
  const resolved = findings.filter(item => item.resolution === "resolved").length
  const open = findings.filter(item => item.resolution === "open").length
  return { recheck: { resolved, open, unverified: total - resolved - open } }
}

function trackActivity(status: Status, started: number, notify: () => void) {
  function onAttempt(attempt: Attempt) {
    const attempts = [...(status.attempts ?? [])]
    if (attempts.at(-1)?.outcome === "running") attempts.pop()
    attempts.push(attempt)
    status.attempts = attempts
    if (attempt.outcome === "running") {
      status.phase = "model"
      status.callStartedMs = performance.now() - started
      status.model = attempt.model
    } else {
      delete status.phase
      delete status.callStartedMs
    }
    notify()
  }

  function advance(phase: "lookup" | "verify" | "delivery") {
    status.phase = phase
    if (phase === "lookup") status.lookups = (status.lookups ?? 0) + 1
    notify()
  }

  // A new prompt finishes the review before the provider receives its abort signal.
  function stop() {
    const last = status.attempts?.at(-1)
    if (last?.outcome === "running" && status.callStartedMs !== undefined) {
      last.outcome = "cancelled"
      last.durationMs = Math.round(performance.now() - started - status.callStartedMs)
    }
    delete status.phase
    delete status.callStartedMs
  }

  return { onAttempt, advance, stop }
}

export async function registerStatus(ctx: Context, stopped: AbortSignal, options: Options) {
  const active = new Map<string, Active>()
  // A note can reach the agent after a new request replaces the live status.
  const unfinished = new Set<Active>()
  const results = new Map<string, Status>()
  const history = options.history ? reviewHistory(ctx.storage, ctx.location) : undefined
  const idle: Status = { state: "idle", model: modelName(options.model), durationMs: 0, files: [], findings: [] }

  function current(sessionID: string): Status {
    const review = active.get(sessionID)
    if (!review) return results.get(sessionID) ?? idle
    if (review.started === undefined) return review.status
    const durationMs = performance.now() - review.started
    if (durationMs >= options.timeoutMs) return { ...review.status, state: "overdue", durationMs }
    return { ...review.status, durationMs, remainingMs: options.timeoutMs - durationMs }
  }

  async function visible(sessionID: string) {
    const session = await ctx.session.get({ sessionID })
    return !stopped.aborted && session.id === sessionID && eligible(session, ctx.location.directory)
  }

  const rpc = await ctx.rpc.register(ReviewRPC, {
    async status(input) {
      const { sessionID, includeHistory } = input as { sessionID?: string, includeHistory?: boolean }
      const route = describeRoute(options.profile)
      if (!sessionID) return { ...idle, route }
      if (!await visible(sessionID)) return {}
      if (!history) return { ...current(sessionID), route }
      if (!includeHistory) return { ...current(sessionID), route, historyEnabled: true }
      const saved = await within(stopped, HISTORY_TIMEOUT_MS, () => history.read(sessionID))
        .catch(() => ({ history: [], historyUnavailable: true }))
      if (stopped.aborted || !await visible(sessionID)) return {}
      return { ...current(sessionID), route, historyEnabled: true, ...saved }
    },
  })

  function notify(sessionID: string) {
    if (stopped.aborted) return
    void rpc.events.emit("updated", { sessionID }).catch(() => {
      if (!stopped.aborted) console.warn("clean-code-review: could not notify the terminal")
    })
  }

  function remember(sessionID: string, result: Status & { state: Outcome }, owner?: Active) {
    if (stopped.aborted) return
    const sent = result.attempts?.filter(wasSent) ?? []
    history?.append(sessionID, {
      finishedAt: Date.now(), durationMs: Math.round(result.durationMs), state: result.state,
      model: result.model, modelCalls: sent.length, tier: sent.at(-1)?.tier,
      findingCount: result.recheck ? 0 : result.findings.length, recheck: result.recheck,
      ...reviewCounts(result), cancelReason: result.cancelReason,
    })
    if (owner && active.get(sessionID) !== owner) {
      if (history) notify(sessionID)
      return
    }
    active.delete(sessionID)
    results.delete(sessionID)
    if (result.cancelReason === "evidence") {
      result.files = []
      delete result.additions
    }
    results.set(sessionID, result)
    if (results.size > MAX_RESULTS) {
      const oldest = results.keys().next().value!
      results.delete(oldest)
      notify(oldest)
    }
    notify(sessionID)
  }

  function show(sessionID: string, status: Status, started?: number) {
    const review = { sessionID, status, started }
    active.set(sessionID, review)
    if (!status.recheck || started !== undefined) results.delete(sessionID)
    notify(sessionID)
    return review
  }

  function clear(sessionID: string) {
    const wasActive = active.delete(sessionID)
    if (results.delete(sessionID) || wasActive) notify(sessionID)
  }

  function pending(sessionID: string, { model, originalCount }: Check, signal: AbortSignal) {
    const review = show(sessionID, { ...idle, state: "pending", model: modelName(model), ...recheckCounts(originalCount) })
    signal.addEventListener("abort", () => {
      if (active.get(sessionID) === review) remember(sessionID, { ...review.status, state: "cancelled" })
    }, { once: true })
  }

  function start(sessionID: string, { model, originalCount }: Check, paths: ReadonlyMap<string, { display: string, addedLines: number }>) {
    const additions = Object.fromEntries(Array.from(paths.values(), path => [path.display, path.addedLines]))
    const status: Status = {
      ...idle, state: "running", model: modelName(model), files: Object.keys(additions), additions, lookups: 0, ...recheckCounts(originalCount),
    }
    const started = performance.now()
    const review = show(sessionID, status, started)
    unfinished.add(review)
    const activity = trackActivity(status, started, () => notify(sessionID))
    const finish: Finish = (state, findings = [], cancelReason) => {
      if (!unfinished.delete(review)) return
      activity.stop()
      remember(sessionID, {
        ...review.status, state, durationMs: performance.now() - started, ...(cancelReason && { cancelReason }),
        ...recheckCounts(originalCount, findings),
        findings: findings.map(({ path, line, rule, reason, fix, resolution }) => ({
          path: paths.get(path)?.display ?? path, line, rule, reason, fix, ...(originalCount && resolution && { resolution }),
        })),
      }, review)
    }
    return {
      finish,
      onAttempt(attempt: Attempt) {
        if (unfinished.has(review)) activity.onAttempt(attempt)
      },
      advance: activity.advance,
    }
  }

  return {
    pending,
    start,
    clear,
    changeAgent(sessionID: string) {
      // Pending edits contain no source. A no-op correction must not restore the previous agent's details.
      if (active.get(sessionID)?.status.state === "pending") results.delete(sessionID)
      else clear(sessionID)
    },
    unchanged(sessionID: string) {
      if (active.get(sessionID)?.status.recheck && active.delete(sessionID)) notify(sessionID)
    },
    background(sessionID: string, count: number) {
      const review = active.get(sessionID)
      if (review?.status.state !== "pending" || (review.status.backgroundCount ?? 0) === count) return
      if (count) review.status.backgroundCount = count
      else delete review.status.backgroundCount
      notify(sessionID)
    },
    removeHistory(sessionID: string) {
      for (const review of unfinished) {
        if (review.sessionID === sessionID) unfinished.delete(review)
      }
      history?.remove(sessionID)
    },
    selectModel(sessionID: string, model: Model) {
      const review = active.get(sessionID)
      if (review?.status.state !== "pending") return
      const name = modelName(model)
      if (review.status.model === name) return
      review.status = { ...review.status, model: name }
      notify(sessionID)
    },
    skip(sessionID: string, state: "baseline" | "failed" | "no-changes" | "partial", started: number, check: Check) {
      remember(sessionID, {
        ...idle, state, model: modelName(check.model ?? options.model), durationMs: performance.now() - started,
        ...recheckCounts(check.originalCount),
      })
    },
  }
}
