// Keep one review per session in memory. A late completion cannot replace a newer review.
import type { Context } from "@opencode/plugin/promise/plugin"
import { within } from "./deadline.ts"
import { reviewHistory } from "./history.ts"
import type { Model } from "./options.ts"
import { eligible } from "./permissions.ts"
import { ReviewRPC, type Outcome, type Status } from "./rpc.ts"

// Sessions can remain unarchived for the lifetime of the server.
const MAX_RESULTS = 64
// History must not hold up live details for more than one tick of the review clock.
const HISTORY_TIMEOUT_MS = 1_000

function modelName(model?: Model) {
  if (!model) return "session"
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
}

export type Finish = (state: Outcome, findings?: Status["findings"]) => void
type Active = { sessionID: string, status: Status, started?: number }

export async function registerStatus(ctx: Context, stopped: AbortSignal, options: { model?: Model, timeoutMs: number, history: boolean }) {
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
      if (!sessionID) return idle
      if (!await visible(sessionID)) return {}
      if (!history) return current(sessionID)
      if (!includeHistory) return { ...current(sessionID), historyEnabled: true }
      const saved = await within(stopped, HISTORY_TIMEOUT_MS, () => history.read(sessionID))
        .catch(() => ({ history: [], historyUnavailable: true }))
      if (stopped.aborted || !await visible(sessionID)) return {}
      return { ...current(sessionID), historyEnabled: true, ...saved }
    },
  })

  function notify(sessionID: string) {
    if (stopped.aborted) return
    void rpc.events.emit("updated", { sessionID }).catch(() => {
      if (!stopped.aborted) console.warn("clean-code-review: could not notify the terminal")
    })
  }

  function remember(sessionID: string, result: Status & { state: Outcome }, modelCalls: number, owner?: Active) {
    if (stopped.aborted) return
    history?.append(sessionID, {
      finishedAt: Date.now(), durationMs: Math.round(result.durationMs), state: result.state,
      model: result.model, modelCalls, findingCount: result.findings.length,
    })
    if (owner && active.get(sessionID) !== owner) {
      if (history) notify(sessionID)
      return
    }
    active.delete(sessionID)
    results.delete(sessionID)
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
    results.delete(sessionID)
    notify(sessionID)
    return review
  }

  function clear(sessionID: string) {
    if (active.delete(sessionID) || results.delete(sessionID)) notify(sessionID)
  }

  function pending(sessionID: string, model: Model | undefined, signal: AbortSignal) {
    const review = show(sessionID, { ...idle, state: "pending", model: modelName(model) })
    signal.addEventListener("abort", () => {
      if (active.get(sessionID) === review) remember(sessionID, { ...review.status, state: "cancelled" }, 0)
    }, { once: true })
  }

  function start(sessionID: string, model: Model | undefined, paths: ReadonlyMap<string, { display: string }>) {
    const files = Array.from(paths.values(), path => path.display)
    const status: Status = { ...idle, state: "running", model: modelName(model), files }
    const started = performance.now()
    const review = show(sessionID, status, started)
    unfinished.add(review)
    const finish: Finish = (state, findings = []) => {
      if (!unfinished.delete(review)) return
      remember(sessionID, {
        ...status, state, durationMs: performance.now() - started,
        findings: findings.map(({ path, line, rule, reason, fix }) => ({
          path: paths.get(path)?.display ?? path, line, rule, reason, fix,
        })),
      }, run.modelCalls, review)
    }
    const run = { finish, modelCalls: 0 }
    return run
  }

  return {
    pending,
    start,
    clear,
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
    skip(sessionID: string, state: "baseline" | "failed" | "no-changes" | "partial", started: number, model?: Model) {
      remember(sessionID, { ...idle, state, model: modelName(model ?? options.model), durationMs: performance.now() - started }, 0)
    },
  }
}
