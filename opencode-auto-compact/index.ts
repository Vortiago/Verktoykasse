// An OpenCode 2 plugin that compacts a session when its turn ends too large, or before its prompt
// cache expires, and that brings its own compaction prompt. See README.md.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createCompactor, type Host } from "./core/compactor.js"
import { createLog } from "./core/log.js"
import { replacePrompt } from "./core/prompt.js"
import { cacheLifetime, effectiveWindow, idleMinimum, turnEndLimit, type Window } from "./core/limits.js"
import { readLog, readSidebar, type Settings } from "./core/settings.js"
import { createWindows } from "./windows.ts"
import { Compaction } from "./rpc.ts"
import { recoverTimers } from "./recovery.ts"

const EVENT_TYPES = [
  "session.execution.started",
  "session.step.started",
  "session.step.ended",
  "session.execution.succeeded",
  "session.model.selected",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.deleted",
] as const

type Log = Host["log"]
type Compactor = ReturnType<typeof createCompactor>
type SessionEvent = ReturnType<typeof subscribe> extends AsyncIterable<infer Event> ? Event : never

function limits(providerID: string, settings: Settings, input: Window, ttl?: string) {
  const window = effectiveWindow(input)
  const lifetime = cacheLifetime(providerID, ttl)
  return {
    ...(Number.isFinite(window) ? { window } : {}),
    limit: Math.ceil(turnEndLimit(input, settings)),
    ...(settings.idle ? { min: idleMinimum(input, settings.idle) } : {}),
    ...(lifetime ? { lifetime } : {}),
  }
}

export default Plugin.define({
  id: "auto-compact",
  async setup(ctx) {
    const log = createLog({
      file: join(homedir(), ".opencode", "auto-compact", "log.jsonl"),
      everything: readLog(ctx.options),
    })
    const windows = createWindows(ctx, log)
    const host = createHost(ctx, log, windows)
    const { settingsFor } = windows
    const changed = readSidebar(ctx.options) ? notify : undefined
    const compactor = createCompactor({ host, settingsFor, changed })
    const rpc = await ctx.rpc.register(Compaction, {
      status: async (input) => {
        if (!changed) return {}
        const { sessionID } = input as { sessionID: string }
        const { followed, model } = await host.readSession(sessionID)
        if (!followed || !model) return {}
        const info = await host.readModel(model)
        if (!info) return {}
        return {
          ...compactor.status(sessionID, model),
          ...limits(model.providerID, settingsFor(model), info.window, info.ttl),
        }
      },
      models: async (input) => {
        if (!changed) return []
        const { sessionID } = input as { sessionID: string }
        if (!(await host.readSession(sessionID)).followed) return []
        const { data } = await ctx.model.list()
        return data.filter(model => model.enabled !== false && (!model.type || model.type === "chat"))
          .map(({ providerID, id, name, limit, settings }) => {
            const options = settingsFor({ providerID, id })
            const account = windows.accountFor(providerID)
            return {
              providerID, id,
              ...(name ? { name } : {}),
              ...(account ? { account } : {}),
              waitForSubagents: options.waitForSubagents,
              ...limits(providerID, options, limit, settings?.cache?.ttl),
            }
          })
      },
    })
    function notify(sessionID: string) {
      void rpc.events.emit("updated", { sessionID }).catch((error) => {
        log({ event: "error", during: "sidebar update", error: String(error) })
      })
    }
    await usePrompt(ctx, log, readFileSync(new URL("./prompt.md", import.meta.url), "utf8").trim())

    const controller = new AbortController()
    const touched = new Set<string>()
    let recovering = true
    try {
      await windows.start(controller.signal, compactor.accountChanged)
    } catch (error) {
      controller.abort()
      throw error
    }
    void followSessions(ctx, compactor, log, controller.signal, changed, id => {
      if (recovering) touched.add(id)
    })
    void recoverTimers({ ctx, host, compactor, windows, signal: controller.signal, touched }).catch(error => {
      if (!controller.signal.aborted) log({ event: "error", during: "idle recovery", error: String(error) })
    }).finally(() => {
      recovering = false
      touched.clear()
    })
    return () => {
      controller.abort()
      compactor.dispose()
    }
  },
})

function createHost(ctx: Context, log: Log, windows: ReturnType<typeof createWindows>): Host {
  return {
    async readSession(sessionID) {
      try {
        const { parentID, time, location, model } = await ctx.session.get({ sessionID })
        // Each location has its own copy of this plugin. A subagent ends for good when its turn ends.
        const followed = !parentID && !time.archived && location.directory === ctx.location.directory
        return { followed, model, busy: (time.busy ?? 0) > (time.idle ?? 0), idleSince: time.idle }
      } catch {
        return { followed: false } // The session was deleted after the event.
      }
    },
    async readModel({ providerID, id }) {
      const { data } = await ctx.model.list()
      const model = data.find((candidate) => candidate.providerID === providerID && candidate.id === id)
      return model && { window: model.limit, ttl: model.settings?.cache?.ttl }
    },
    async readRequest(sessionID, messageID) {
      const current = await this.readSession(sessionID)
      if (!current.followed || current.busy) return
      const messages = await ctx.session.context({ sessionID })
      const last = messages.findLast(message => message.type === "assistant" || message.type === "compaction")
      if (last?.type !== "assistant" || last.id !== messageID || last.error) return
      if (!windows.matchesAccount(last.model.providerID, last.credentialID)) return
      return { model: last.model, sentAt: last.time.created }
    },
    async hasRunningSubagent(sessionID) {
      const { data } = await ctx.session.list({ parentID: sessionID })
      return data.some(({ time }) => time.busy !== undefined && time.busy > (time.idle ?? 0))
    },
    async compact(sessionID) {
      await ctx.session.compact({ sessionID })
    },
    log,
  }
}

async function usePrompt(ctx: Context, log: Log, prompt: string): Promise<void> {
  await ctx.session.hook("http.request", async (event) => {
    if (event.kind !== "compaction") return
    const body = replacePrompt(await event.request.clone().text(), prompt)
    if (body === undefined) {
      log({ event: "prompt-not-found", sessionID: event.sessionID, effect: "OpenCode's own prompt is used" })
      return
    }
    const headers = new Headers(event.request.headers)
    headers.delete("content-length") // It counts the old body.
    event.request = new Request(event.request, { headers, body })
  })
}

function subscribe(ctx: Context, signal: AbortSignal) {
  return ctx.event.subscribe({ types: [...EVENT_TYPES], signal })
}

async function followSessions(
  ctx: Context, compactor: Compactor, log: Log, signal: AbortSignal,
  changed: ((id: string) => void) | undefined, touched: (id: string) => void,
): Promise<void> {
  try {
    for await (const event of subscribe(ctx, signal)) {
      touched(event.data.sessionID)
      // Not awaited: a new turn must be seen while the end of the last one is still checked.
      // One failed call must not end the loop, because every session of this location depends on it.
      void dispatch(compactor, event).catch((error) => {
        log({ event: "error", sessionID: event.data.sessionID, during: event.type, error: String(error) })
      }).finally(() => changed?.(event.data.sessionID))
    }
  } catch (error) {
    if (!signal.aborted) log({ event: "error", during: "the event stream", error: String(error) })
  }
}

async function dispatch(compactor: Compactor, event: SessionEvent): Promise<void> {
  const { sessionID } = event.data
  switch (event.type) {
    case "session.execution.started":
      return compactor.turnStarted(sessionID)
    case "session.step.started":
      return compactor.stepStarted(sessionID, { model: event.data.model, sentAt: event.data.started })
    case "session.step.ended":
      return compactor.stepEnded(sessionID, event.data.tokens, event.data.assistantMessageID)
    case "session.execution.succeeded":
      return compactor.turnEnded(sessionID)
    case "session.compaction.started":
      return compactor.compactionStarted(sessionID)
    case "session.compaction.ended": {
      const { reason, cost, tokens, model } = event.data
      return compactor.compactionEnded(sessionID, { reason, cost, tokens, model })
    }
    case "session.compaction.failed":
      return compactor.compactionFailed(sessionID, event.data.error.message, event.data.reason)
    case "session.deleted":
      return compactor.forget(sessionID)
  }
}
