// The server follows user messages and turn endings. Reading the sidebar never calls the model.
import { homedir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createFileStore } from "../../core/file-store.js"
import { readSettings } from "../../core/settings.js"
import { createSidecar, type Host, type Message } from "../../core/sidecar.js"
import { summaryJob, type Summary } from "../../jobs/summary/index.ts"
import { atDelivery, atTurnEnd, toMessages } from "./messages.ts"
import { SummarySidecar, type SummaryTimes } from "./rpc.ts"

const EVENTS = [
  "session.inbox.delivered",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.archived",
  "session.deleted",
  "session.moved",
  "session.revert.committed",
] as const

// A shared local model can have other requests ahead of this one.
const TIMEOUT_MS = 180_000
// JavaScript limits dates to 100 million days from the Unix epoch.
const MAX_DATE_MS = 8_640_000_000_000_000
const DEFAULTS = { model: "koishi/current", effort: "low" }

// Reloads can overlap or skip cleanup. Only a newer, registered plugin can replace an owner.
type Owner = { revision: number, controller: AbortController }
const RUNNING = Symbol.for("summary-sidecar.owners")
const shared = globalThis as { [RUNNING]?: { revision: number, owners: Map<string, Owner> } }
const running = (shared[RUNNING] ??= { revision: 0, owners: new Map<string, Owner>() })

function takeOver({ directory, workspaceID }: Context["location"], owner: Owner) {
  const key = JSON.stringify([directory, workspaceID])
  const previous = running.owners.get(key)
  if (previous && previous.revision > owner.revision) return false
  previous?.controller.abort()
  running.owners.set(key, owner)
  owner.controller.signal.addEventListener("abort", () => running.owners.delete(key))
  return true
}

async function follows(ctx: Context, sessionID: string) {
  try {
    const { parentID, time, location } = await ctx.session.get({ sessionID })
    return !parentID && time.archived === undefined && location.directory === ctx.location.directory
  } catch {
    return false // The session can disappear between an event and its lookup.
  }
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && value > 0 && value <= MAX_DATE_MS && Number.isInteger(value)
}

function cachedSummary(saved?: SummaryTimes & { data: Summary }) {
  if (!saved?.data) return
  return {
    summary: saved.data,
    ...(isTimestamp(saved.updatedAt) ? { updatedAt: saved.updatedAt } : {}),
    ...(isTimestamp(saved.checkedAt) ? { checkedAt: saved.checkedAt } : {}),
  }
}

export default Plugin.define({
  id: "summary-sidecar",
  async setup(ctx) {
    const { model, effort } = readSettings(ctx.options.model === undefined ? { ...DEFAULTS, ...ctx.options } : ctx.options)
    const revision = ++running.revision
    const controller = new AbortController()
    const { signal } = controller
    const store = createFileStore(join(homedir(), ".opencode", "summary-sidecar"))
    const active = new Map<string, Promise<void>>()
    const loaded = new Map<string, ReturnType<typeof cachedSummary>>()
    const failed = new Set<string>()
    const pending = new Map<string, { messages: Message[], hasRequest: boolean }>()

    const host: Host = {
      ...store,
      load(sessionID) {
        const saved = store.load(sessionID)
        loaded.set(sessionID, cachedSummary(saved))
        return saved
      },
      async readMessages(sessionID) {
        const next = pending.get(sessionID)
        pending.delete(sessionID)
        return next?.messages ?? toMessages(await ctx.session.context({ sessionID }))
      },
      save(sessionID, state) {
        // A new user request can change the goal while the model is still writing the old pitch.
        if (pending.get(sessionID)?.hasRequest) return
        const previous = loaded.get(sessionID)
        const checkedAt = Date.now()
        const updatedAt = isDeepStrictEqual(previous?.summary, state.data) ? previous?.updatedAt : checkedAt
        // Only data goes into the model prompt. Dates must never count as evidence for measurements.
        const saved = { ...state, updatedAt, checkedAt }
        store.save(sessionID, saved)
      },
      async generate(prompt, forgotten) {
        const result = await ctx.experimental.generate.text(
          { prompt, model: { ...model, variant: effort } },
          { signal: AbortSignal.any([signal, forgotten, AbortSignal.timeout(TIMEOUT_MS)]) },
        )
        return result.text
      },
      log(sessionID, entry) {
        // Parser errors can quote the model reply. Keep those out of the UI and logs.
        if (entry.problem) failed.add(sessionID)
        else failed.delete(sessionID)
      },
      canRemind: async () => false,
      remind: async () => false,
    }
    const sidecar = createSidecar({ job: summaryJob, host, signal, retryDelaysMs: [] })
    const rpc = await ctx.rpc.register(SummarySidecar, {
      async get(input) {
        const { sessionID } = input as { sessionID: string }
        if (!(await follows(ctx, sessionID))) return {}
        return {
          busy: active.has(sessionID), model: `${model.providerID}/${model.id}`,
          ...(effort ? { effort } : {}), ...cachedSummary(store.load(sessionID)),
          ...(failed.has(sessionID) ? { problem: "Could not update the summary. Refresh to try again." } : {}),
        }
      },
      async refresh(input) {
        const { sessionID } = input as { sessionID: string }
        if (await follows(ctx, sessionID) && !signal.aborted && !active.has(sessionID)) {
          track(sessionID, sidecar.refresh(sessionID))
        }
        return {}
      },
    })

    function notify(sessionID: string) {
      void rpc.events.emit("updated", { sessionID }).catch(report)
    }

    function forget(sessionID: string) {
      sidecar.forget(sessionID)
      active.delete(sessionID)
      loaded.delete(sessionID)
      pending.delete(sessionID)
    }

    function invalidate(sessionID: string, event: string) {
      forget(sessionID)
      failed.delete(sessionID)
      if (event === "session.deleted" || event === "session.revert.committed") {
        try {
          store.removeState(sessionID)
        } catch (error) {
          report(error)
        }
      }
      notify(sessionID)
    }

    function track(sessionID: string, check: Promise<void>) {
      if (active.get(sessionID) === check) return
      active.set(sessionID, check)
      notify(sessionID)
      void check.finally(() => {
        if (signal.aborted || active.get(sessionID) !== check) return
        forget(sessionID)
        notify(sessionID)
      }).catch(report)
    }

    function report(error: unknown) {
      if (!signal.aborted) console.error("summary-sidecar:", error)
    }

    async function followSessions() {
      for await (const event of ctx.event.subscribe({ types: [...EVENTS], signal })) {
        if (signal.aborted) return
        const location = event.location
        if (location && (location.workspaceID !== ctx.location.workspaceID || location.directory !== ctx.location.directory)) continue
        const { sessionID } = event.data
        if (event.type === "session.deleted" || event.type === "session.archived" ||
            event.type === "session.moved" || event.type === "session.revert.committed") {
          invalidate(sessionID, event.type)
          continue
        }
        if (!(await follows(ctx, sessionID)) || signal.aborted) continue
        const infos = await ctx.session.context({ sessionID }).catch(report)
        if (!infos || signal.aborted) continue
        const delivered = event.type === "session.inbox.delivered"
        const messages = delivered ? atDelivery(infos, event.data.inboxID) : atTurnEnd(infos, event.created)
        if (!messages) continue
        const hasRequest = delivered || pending.get(sessionID)?.hasRequest === true
        pending.set(sessionID, { messages, hasRequest })
        if (delivered) {
          track(sessionID, sidecar.promptDelivered(sessionID))
        } else if (event.type === "session.execution.succeeded") {
          track(sessionID, sidecar.turnEnded(sessionID))
        } else {
          track(sessionID, sidecar.turnStopped(sessionID))
        }
      }
    }

    if (!takeOver(ctx.location, { revision, controller })) {
      controller.abort()
      await rpc.dispose()
      return
    }
    void followSessions().catch(report)
    return () => controller.abort()
  },
})
