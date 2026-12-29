// Rebuild live idle timers from OpenCode's own timestamps without saving a second session history.
import type { Context } from "@opencode/plugin/promise/plugin"
import type { createCompactor, Host } from "./core/compactor.js"
import type { readSettings } from "./core/settings.js"
import { cacheLifetime, idleMinimum, turnEndLimit } from "./core/limits.js"

type Session = Awaited<ReturnType<Context["session"]["list"]>>["data"][number]
type Recovery = {
  ctx: Context
  host: Host
  compactor: ReturnType<typeof createCompactor>
  settingsFor: ReturnType<typeof readSettings>
  signal: AbortSignal
  touched: Set<string>
  switched: Set<string>
}

export async function recoverTimers(recovery: Recovery) {
  const { ctx, host, signal, touched } = recovery
  const models = new Map<string, ReturnType<Host["readModel"]>>()
  const readModel: Host["readModel"] = model => {
    const key = `${model.providerID}/${model.id}`
    const result = models.get(key) ?? host.readModel(model)
    models.set(key, result)
    return result
  }
  let cursor: string | undefined
  do {
    const page = await ctx.session.list({ directory: ctx.location.directory, parentID: null, archived: false, cursor })
    for (const session of page.data) {
      if (signal.aborted) return
      if (touched.has(session.id)) continue
      try {
        await recoverSession(recovery, session, readModel)
      } catch (error) {
        if (!signal.aborted) host.log({ event: "error", during: "idle recovery", sessionID: session.id, error: String(error) })
      }
    }
    cursor = page.cursor?.next ?? undefined
  } while (cursor && !signal.aborted)
}

async function recoverSession(recovery: Recovery, session: Session, readModel: Host["readModel"]) {
  const { ctx, host, compactor, settingsFor, signal, touched, switched } = recovery
  const { id, time, model } = session
  if (!model || session.parentID || time.archived || session.location.directory !== ctx.location.directory) return
  if (switched.has(model.providerID)) return
  if (!time.idle || (time.busy ?? 0) > time.idle || session.outcome !== "succeeded") return
  const settings = settingsFor(model)
  if (!settings.idle) return
  const info = await readModel(model)
  if (!info) return
  const lifetime = cacheLifetime(model.providerID, info.ttl)
  if (!lifetime || time.idle + lifetime <= Date.now() || signal.aborted || touched.has(id)) return

  const messages = await ctx.session.context({ sessionID: id })
  const last = messages.findLast(message => message.type === "assistant" || message.type === "compaction")
  if (last?.type !== "assistant" || last.error || !last.tokens || last.time.created + lifetime <= Date.now()) return
  if (last.model.id !== model.id || last.model.providerID !== model.providerID) return
  const { input, output, cache } = last.tokens
  const size = input + output + cache.read + cache.write
  if (size < idleMinimum(info.window, settings.idle) || size >= turnEndLimit(info.window, settings)) return
  if (settings.waitForSubagents && await host.hasRunningSubagent(id)) return
  const current = await host.readSession(id)
  if (!current.followed || current.busy || current.idleSince !== time.idle) return
  if (current.model?.id !== model.id || current.model.providerID !== model.providerID) return
  if (signal.aborted || touched.has(id) || switched.has(model.providerID)) return
  compactor.restoreIdle(id, { model, size, sentAt: last.time.created, lifetime })
}
