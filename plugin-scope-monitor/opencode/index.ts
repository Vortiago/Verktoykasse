// Observe the main agent's tool continuations. Advice lives for one outgoing request.
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { textGenerator } from "../sidecar-core/generate.ts"
import { claimLocation } from "../sidecar-core/ownership.ts"
import { isOwnRootSession } from "../sidecar-core/session.ts"
import { describeStatus, readSettings } from "../sidecar-core/settings.js"
import { createMonitor } from "./monitor.ts"
import { ScopeMonitor } from "./rpc.ts"

const ID = "scope-monitor"
const FORGET = ["session.deleted", "session.archived", "session.revert.committed", "session.moved"] as const
const END = ["session.execution.failed", "session.execution.interrupted", "session.agent.selected"] as const

async function follow(ctx: Context, monitor: ReturnType<typeof createMonitor>, signal: AbortSignal) {
  try {
    for await (const event of ctx.event.subscribe({ types: [...FORGET, ...END], signal })) {
      if (signal.aborted) return
      if (event.location && event.location.workspaceID !== ctx.location.workspaceID) continue
      if (FORGET.some(type => event.type === type)) monitor.forget(event.data.sessionID)
      else monitor.end(event.data.sessionID)
    }
  } catch {
    if (!signal.aborted) console.error("scope-monitor: session events unavailable")
  }
}

export default Plugin.define({
  id: ID,
  async setup(ctx) {
    const { signal, takeOver, release } = claimLocation(ID, ctx.location)
    // A reviewer reads private work. Require an explicit destination before sending any of it.
    const settings = ctx.options.model === undefined ? undefined : readSettings({ effort: "low", ...ctx.options })
    const monitor = settings && createMonitor({
      signal,
      generate: textGenerator(ctx, settings),
      async read(sessionID, signal) {
        const session = await ctx.session.get({ sessionID }, { signal })
        if (!isOwnRootSession(session, ctx.location.directory) || session.agent === "plan") return
        return ctx.session.context({ sessionID }, { signal })
      },
      updated(sessionID) {
        if (!signal.aborted) void rpc.events.emit("updated", { sessionID }).catch(() => {
          if (!signal.aborted) console.error("scope-monitor: could not update the footer")
        })
      },
    })
    const rpc = await ctx.rpc.register(ScopeMonitor, {
      async status(input) {
        const { sessionID } = input as { sessionID: string }
        if (!settings || !monitor) return { state: "off", checks: 0, nudges: 0 }
        return { ...describeStatus(settings), ...monitor.status(sessionID) }
      },
    })
    if (!takeOver()) return rpc.dispose()
    if (!monitor) return release

    await ctx.session.hook("prompt", ({ sessionID }) => monitor.end(sessionID))
    await ctx.session.hook("experimental.step", ({ sessionID, first }) => {
      if (first) monitor.end(sessionID)
    })
    await ctx.session.hook("experimental.idle", ({ sessionID }) => monitor.end(sessionID))
    await ctx.tool.hook("execute.after", event => {
      if (event.tool === "question") monitor.end(event.sessionID)
    })
    await ctx.session.hook("context", ({ sessionID, agent, messages }) => {
      const text = monitor.next(sessionID, agent)
      if (text) messages.push({ role: "user", content: [{ type: "text", text }] })
    })
    void follow(ctx, monitor, signal)
    return release
  },
})
