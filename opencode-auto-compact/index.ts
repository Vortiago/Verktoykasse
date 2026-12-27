// An OpenCode 2 plugin that compacts a session when its turn ends too large, or before its prompt
// cache expires, and that brings its own compaction prompt. See README.md.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createCompactor, type Host } from "./core/compactor.js"
import { replacePrompt } from "./core/prompt.js"
import { readSettings } from "./core/settings.js"

const LOG_FILE = join(homedir(), ".opencode", "auto-compact", "log.jsonl")

const EVENT_TYPES = [
  "session.execution.started",
  "session.step.started",
  "session.step.ended",
  "session.execution.succeeded",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.deleted",
] as const

type Compactor = ReturnType<typeof createCompactor>
type SessionEvent = ReturnType<typeof subscribe> extends AsyncIterable<infer Event> ? Event : never

export default Plugin.define({
  id: "auto-compact",
  async setup(ctx) {
    const compactor = createCompactor({ host: createHost(ctx), settingsFor: readSettings(ctx.options) })
    await usePrompt(ctx, readFileSync(new URL("./prompt.md", import.meta.url), "utf8").trim())

    const controller = new AbortController()
    void followSessions(ctx, compactor, controller.signal)
    return () => {
      controller.abort()
      compactor.dispose()
    }
  },
})

function createHost(ctx: Context): Host {
  return {
    async readSession(sessionID) {
      try {
        const { parentID, time, location, model } = await ctx.session.get({ sessionID })
        // Each location has its own copy of this plugin. A subagent ends for good when its turn ends.
        const followed = !parentID && !time.archived && location.directory === ctx.location.directory
        return { followed, model }
      } catch {
        return { followed: false } // The session was deleted after the event.
      }
    },
    async readModel({ providerID, id }) {
      const { data } = await ctx.model.list()
      const model = data.find((candidate) => candidate.providerID === providerID && candidate.id === id)
      return model && { window: model.limit, ttl: model.settings?.cache?.ttl }
    },
    async hasRunningSubagent(sessionID) {
      const { data } = await ctx.session.list({ parentID: sessionID })
      return data.some(({ time }) => time.busy !== undefined && time.busy > (time.idle ?? 0))
    },
    async compact(sessionID) {
      await ctx.session.compact({ sessionID })
    },
    log(entry) {
      mkdirSync(dirname(LOG_FILE), { recursive: true })
      appendFileSync(LOG_FILE, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`)
    },
  }
}

async function usePrompt(ctx: Context, prompt: string): Promise<void> {
  await ctx.session.hook("http.request", async (event) => {
    if (event.kind !== "compaction") return
    const body = replacePrompt(await event.request.clone().text(), prompt)
    if (body === undefined) {
      console.warn("auto-compact: OpenCode's compaction prompt was not found, so it is used unchanged")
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

async function followSessions(ctx: Context, compactor: Compactor, signal: AbortSignal): Promise<void> {
  try {
    for await (const event of subscribe(ctx, signal)) {
      // Not awaited: a new turn must be seen while the end of the last one is still checked.
      // One failed call must not end the loop, because every session of this location depends on it.
      void dispatch(compactor, event).catch((error) => {
        console.error(`auto-compact: ${event.type} was not handled`, error)
      })
    }
  } catch (error) {
    if (!signal.aborted) console.error("auto-compact: the event stream ended", error)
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
      return compactor.stepEnded(sessionID, event.data.tokens)
    case "session.execution.succeeded":
      return compactor.turnEnded(sessionID)
    case "session.compaction.ended": {
      const { reason, cost, tokens } = event.data
      return compactor.compactionEnded(sessionID, { reason, cost, tokens })
    }
    case "session.compaction.failed":
      return compactor.compactionFailed(sessionID, event.data.error.message)
    case "session.deleted":
      return compactor.forget(sessionID)
  }
}
