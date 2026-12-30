// Keep one record per session in OpenCode. A failed summary must still be able to resume its predecessor.
import type { Context } from "@opencode/plugin/promise/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { Host } from "../core/compactor.js"
import { effectiveWindow } from "../core/limits.js"
import { isSameModel } from "../core/settings.js"
import { advance, formatHistory, type History, type Message } from "./history.ts"

type Checkpoint = { id: string; history: History }
type Held = { keepID: string; history: History }
type Rendered = { id: string; model: SessionContext["model"]; saved?: Checkpoint; text: string }

// About 12,000 tokens of English. This limit applies only to quotes, independently of the generated summary.
const MAX_BYTES = 48_000
// Evicting a rendered copy leaves the record in OpenCode storage.
const MAX_CACHED_SESSIONS = 128
const key = (sessionID: string) => `history/1/${sessionID}`

function isSummary(message?: Message) {
  return message?.type === "compaction" && message.status === "completed" && !message.native
}

function checkpointID(event: SessionContext) {
  const first = event.messages[0]
  if (first?.role !== "user" || !first.id) return
  const part = first.content[0]
  if (part?.type !== "text" || !part.text.startsWith("<conversation-checkpoint>\n")) return
  return first.id
}

function insert(event: SessionContext, quotes: string) {
  const first = event.messages[0]
  if (!quotes || first.role !== "user") return
  const [part, ...rest] = first.content
  if (part.type !== "text") return
  const end = part.text.lastIndexOf("</conversation-checkpoint>")
  if (end < 0 || part.text.slice(0, end).endsWith("</user-history>\n")) return
  const text = part.text.slice(0, end) + quotes + "\n" + part.text.slice(end)
  event.messages[0] = { ...first, content: [{ ...part, text }, ...rest] }
}

function capture(event: SessionContext, messages: readonly Message[], previous?: History): Checkpoint | Held | undefined {
  const running = messages.findIndex(m => m.type === "compaction" && m.status === "running")
  if (running >= 0) {
    return { id: messages[running].id, history: advance(previous, messages.slice(0, running), MAX_BYTES) }
  }

  // A background summary stops before the first retained assistant reply. The live session may already
  // have advanced, so locate that reply from the transcript OpenCode actually sent to the hook.
  const sent = new Set(event.messages.flatMap(m => m.id ? [m.id] : []))
  const last = messages.findLastIndex(m => sent.has(m.id))
  const anchor = messages[last + 1]
  if (last < 0 || anchor?.type !== "assistant") return
  const history = advance(previous, messages.slice(0, last + 1), MAX_BYTES)
  // OpenCode keeps the later turns as recent text. They have no typed records after the swap.
  return { keepID: anchor.id, history: { exchanges: history.exchanges, omitted: true } }
}

export async function keepHistory(ctx: Context, host: Host) {
  const rendered = new Map<string, Rendered>()
  const pending = new Map<string, Promise<void>>()

  // Serialise changes to one record so a slow save cannot undo a deletion or revert.
  function serialise(sessionID: string, change: () => Promise<void>) {
    const work = (pending.get(sessionID) ?? Promise.resolve()).then(change).catch(() => {
      host.log({ event: "history-unavailable", sessionID })
    }).finally(() => {
      if (pending.get(sessionID) === work) pending.delete(sessionID)
    })
    pending.set(sessionID, work)
    return work
  }

  async function restore(sessionID: string, first: Message): Promise<Checkpoint | undefined> {
    const saved = await ctx.storage.get(key(sessionID))
    if (!Array.isArray(saved)) return
    const match = saved.find(item => item?.id === first.id) ??
      saved.find(item => item?.keepID && item.keepID === first.metadata?.keepID)
    if (Array.isArray(match?.history?.exchanges)) return { id: first.id, history: match.history }
  }

  async function render(saved: Checkpoint, model: SessionContext["model"]) {
    const info = await host.readModel(model).catch(() => {
      // A missing limit prevents insertion. The next checkpoint can still carry the record forward.
      host.log({ event: "history-unavailable", during: "model lookup" })
    })
    const window = info && effectiveWindow(info.window)
    if (!window || !Number.isFinite(window)) return ""
    // At four bytes per token this adds about 3% to a small window.
    return formatHistory(saved.history, Math.min(MAX_BYTES, Math.floor(window / 8)))
  }

  async function attach(event: SessionContext, id: string, records?: readonly Message[]) {
    const { model, sessionID } = event
    let entry = rendered.get(sessionID)
    if (!entry || entry.id !== id || !isSameModel(entry.model, model)) {
      const active = (records ?? await ctx.session.context({ sessionID }))[0]
      if (active?.id !== id || !isSummary(active)) return
      const saved = await restore(sessionID, active)
      entry = { id, model, saved, text: saved ? await render(saved, model) : "" }
      if (rendered.size >= MAX_CACHED_SESSIONS) rendered.delete(rendered.keys().next().value!)
      rendered.set(sessionID, entry)
    }
    insert(event, entry.text)
    return entry.saved
  }

  await ctx.session.hook("context", event => {
    const id = checkpointID(event)
    if (id) return serialise(event.sessionID, async () => { await attach(event, id) })
  })

  await ctx.session.hook("compaction", event => {
    if (event.result) return
    const { sessionID } = event
    return serialise(sessionID, async () => {
      if (!(await host.readSession(sessionID)).followed) return
      const records = await ctx.session.context({ sessionID })
      const first = records[0]
      const id = checkpointID(event)
      if (id !== (isSummary(first) ? first.id : undefined)) return
      const current = id ? await attach(event, id, records) : undefined
      const next = capture(event, records, current?.history)
      if (next) await ctx.storage.set(key(sessionID), current ? [current, next] : [next])
    })
  })

  return {
    clear: () => rendered.clear(),
    forget: (sessionID: string) => serialise(sessionID, async () => {
      rendered.delete(sessionID)
      await ctx.storage.remove(key(sessionID))
    }),
    revert: (sessionID: string) => serialise(sessionID, async () => {
      rendered.delete(sessionID)
      // OpenCode 2.6.7 can publish a committed revert without a location.
      if (!(await host.readSession(sessionID)).followed) return
      const [first] = await ctx.session.context({ sessionID })
      const current = isSummary(first) && await restore(sessionID, first)
      if (current) await ctx.storage.set(key(sessionID), [current])
      else await ctx.storage.remove(key(sessionID))
    }),
  }
}
