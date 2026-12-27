// Keep one review per session in memory. A late completion cannot replace a newer review.
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Model } from "./options.ts"
import { eligible } from "./permissions.ts"
import { ReviewRPC, type Status } from "./rpc.ts"

// Sessions can remain unarchived for the lifetime of the server.
const MAX_RESULTS = 64

function modelName(model?: Model) {
  if (!model) return "session"
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
}

export type Finish = (state: Exclude<Status["state"], "running" | "idle">, findings?: Status["findings"]) => void

export async function registerStatus(ctx: Context, stopped: AbortSignal, options: { model?: Model, timeoutMs: number }) {
  const active = new Map<string, { status: Status, started: number }>()
  const results = new Map<string, Status>()
  const idle: Status = { state: "idle", model: modelName(options.model), durationMs: 0, files: [], findings: [] }

  const rpc = await ctx.rpc.register(ReviewRPC, {
    async status(input) {
      const { sessionID } = input as { sessionID?: string }
      if (!sessionID) return idle
      const session = await ctx.session.get({ sessionID })
      if (stopped.aborted || session.id !== sessionID || !eligible(session, ctx.location.directory)) return {}
      const review = active.get(sessionID)
      if (!review) return results.get(sessionID) ?? idle
      const durationMs = performance.now() - review.started
      if (durationMs >= options.timeoutMs) return { ...review.status, state: "overdue", durationMs }
      return { ...review.status, durationMs, remainingMs: options.timeoutMs - durationMs }
    },
  })

  function notify(sessionID: string) {
    if (stopped.aborted) return
    void rpc.events.emit("updated", { sessionID }).catch(() => {
      if (!stopped.aborted) console.warn("clean-code-review: could not notify the terminal")
    })
  }

  function remember(sessionID: string, result: Status) {
    results.delete(sessionID)
    results.set(sessionID, result)
    if (results.size > MAX_RESULTS) {
      const oldest = results.keys().next().value!
      results.delete(oldest)
      notify(oldest)
    }
    notify(sessionID)
  }

  function start(sessionID: string, model: Model | undefined, paths: ReadonlyMap<string, { display: string }>): Finish {
    const files = Array.from(paths.values(), path => path.display)
    const status: Status = { ...idle, state: "running", model: modelName(model), files }
    const review = { status, started: performance.now() }
    active.set(sessionID, review)
    results.delete(sessionID)
    notify(sessionID)
    return (state, findings = []) => {
      if (stopped.aborted || active.get(sessionID) !== review) return
      active.delete(sessionID)
      remember(sessionID, {
        ...status, state, durationMs: performance.now() - review.started,
        findings: findings.map(({ path, line, rule, reason, fix }) => ({
          path: paths.get(path)?.display ?? path, line, rule, reason, fix,
        })),
      })
    }
  }

  return {
    start,
    clear(sessionID: string) {
      if (active.delete(sessionID) || results.delete(sessionID)) notify(sessionID)
    },
    fail(sessionID: string, state: "baseline" | "failed") {
      remember(sessionID, { ...idle, state })
    },
  }
}
