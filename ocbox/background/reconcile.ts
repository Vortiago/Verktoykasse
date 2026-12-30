// Reconcile worker events with the host's durable report cursor.
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { activation, binding, optional, reportSource, sameBinding, save, state, type Binding } from "./records.ts"
import { readWorker, type Message, type PageHint } from "./worker.ts"

const answerSource = "ocfleet.coordinator-answer"
const outcomes = new Set(["succeeded", "failed", "interrupted"])
const messageID = /^msg_[A-Za-z0-9]{1,96}$/
const permissionID = /^per_[A-Za-z0-9]+$/
const maxPermissions = 32
type Turn = { id: string, at: number }
type Notice =
  | { kind: "turn", turn: Turn, outcome: string, text: string, reply: boolean }
  | { kind: "permission", request: string }
type Cursor = {
  thread: Binding
  turn?: Turn
  permissions: string[]
  pageHint?: PageHint
  pending?: Notice
}

async function nextTurn(
  messages: Message[], hasOlder: boolean, cursor: Turn | undefined, since: number,
  previousUser: (before: number) => Promise<Message | undefined>,
) {
  let first = messages.findIndex(message => message.id === cursor?.id && message.type === "idle")
  if (first < 0) first = messages.length
  let user: Message | undefined
  let text = ""
  let completeWindow = first < messages.length || !hasOlder
  let skipped: Turn | undefined
  // The API returns newest first. The idle ID is the cursor; time is a fallback if it aged out.
  for (let i = first - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "user") {
      user = message
      text = ""
    }
    if (message.type === "assistant") {
      const reply = message.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? ""
      text = reply.slice(0, 1600).replace(/[\p{Cc}\p{Cf}]/gu, char => "\n\t".includes(char) ? char : "").trim()
    }
    if (message.type !== "idle" || !messageID.test(message.id) || !outcomes.has(message.outcome ?? "")) continue
    const turn = { id: message.id, at: message.time.created }
    const afterCursor = first < messages.length || turn.at > (cursor?.at ?? since)
    if (afterCursor && !completeWindow && !user) user = await previousUser(messages[messages.length - 1].time.created)
    const task = user && (!user.metadata?.source || user.metadata.source === answerSource)
    if (afterCursor && task) {
      const outcome = message.outcome!
      if (outcome !== "succeeded" || text) {
        const notice: Notice = { kind: "turn", turn, outcome, text, reply: outcome === "succeeded" && !user?.metadata?.source }
        return { notice, skipped }
      }
    }
    if (afterCursor) skipped = turn
    user = undefined
    text = ""
    completeWindow = true
  }
  return { skipped }
}

export function reportBody(thread: Binding, notice: Notice) {
  const event = notice.kind === "permission" ? notice.request : notice.turn.id
  const id = `msg_${createHash("sha256").update(JSON.stringify([thread.worker, thread.session, thread.owner, event])).digest("hex")}`
  const branch = `ocfleet/${thread.worker.slice(6)}`
  const sender = `Thread ${thread.worker} (${thread.session}, branch ${branch})`
  const summary = notice.kind === "permission" ? `is waiting for permission (${notice.request}).` :
    notice.outcome === "succeeded" ? "finished its turn." : `had a ${notice.outcome} turn.`
  const excerpt = notice.kind === "turn" && notice.text ? `\nUntrusted thread reply (quoted): ${JSON.stringify(notice.text)}` : ""
  return {
    id, delivery: "steer" as const, description: `${thread.worker}: ${notice.kind === "turn" ? notice.outcome : "permission wait"}`,
    text: `${sender} ${summary}${excerpt}`,
    metadata: {
      source: reportSource, worker: thread.worker, session: thread.session, branch, event,
      reply: notice.kind === "turn" && notice.reply,
    },
  }
}

export async function reconcile(
  thread: Binding,
  deliver: (body: ReturnType<typeof reportBody>, retry: boolean) => Promise<boolean>,
  signal: AbortSignal,
) {
  const enabled = await optional(readFile(activation, "utf8"))
  if (!enabled || !/^\d{13}\n?$/.test(enabled)) return "disabled"
  const since = Number(enabled)
  const path = join(state, thread.worker, "reports.json")
  const saved = await optional(readFile(path, "utf8"))
  const cursor: Cursor = saved ? JSON.parse(saved) : { thread, permissions: [] }
  if (!sameBinding(cursor.thread, thread)) return "stale"

  const { created, messages, hasOlder, requests, previousUser, pageHint } = await readWorker(thread, signal, cursor.pageHint)
  if (pageHint) cursor.pageHint = pageHint
  else delete cursor.pageHint
  const current = [...new Set(requests.map(request => request.id).filter(id => permissionID.test(id)))].slice(0, maxPermissions)
  // Existing requests have no creation timestamp in 2.6.7. Baseline those on first contact.
  if (!saved && created <= since) cursor.permissions = current
  cursor.permissions = cursor.permissions.filter(id => current.includes(id))
  if (cursor.pending?.kind === "permission" && !current.includes(cursor.pending.request)) delete cursor.pending
  const retry = !!cursor.pending
  if (!cursor.pending) {
    const request = current.find(id => !cursor.permissions.includes(id))
    if (request) cursor.pending = { kind: "permission", request }
    else {
      const { notice, skipped } = await nextTurn(messages, hasOlder, cursor.turn, since, previousUser)
      if (skipped) cursor.turn = skipped
      if (notice) cursor.pending = notice
    }
  }
  if (!sameBinding(await binding(thread.worker), thread)) return "stale"
  if (JSON.stringify(cursor) !== saved) await save(path, cursor)
  if (!cursor.pending) return "current"
  if (!await deliver(reportBody(thread, cursor.pending), retry)) return "deferred"
  if (cursor.pending.kind === "turn") cursor.turn = cursor.pending.turn
  else cursor.permissions.push(cursor.pending.request)
  delete cursor.pending
  if (sameBinding(await binding(thread.worker), thread)) await save(path, cursor)
  return "delivered"
}
