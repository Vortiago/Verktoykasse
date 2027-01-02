// Reconcile worker events with the host's durable report cursor.
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { activation, binding, optional, reportSource, sameBinding, save, state, type Binding } from "./records.ts"
import { readWorker, type Message, type PageHint } from "./worker.ts"
import { retrySubmissions } from "../questions/host.ts"
import { automaticAnswerSource, cardsFor, observeQuestions, questionAttention, questionSource, type CardView } from "../questions/state.ts"

const outcomes = new Set(["succeeded", "failed", "interrupted"])
const messageID = /^msg_[A-Za-z0-9]{1,96}$/
const permissionID = /^per_[A-Za-z0-9]+$/
const maxPermissions = 32
const maxTurns = 32
const batchSize = 4
type Turn = { id: string, at: number }
type Notice =
  | { kind: "turn", turn: Turn, outcome: string, text: string, reply: boolean }
  | { kind: "permission", request: string }
  | { kind: "gap", after: string }
  | { kind: "overflow", category: "turn" | "permission", after: string }
  | { kind: "question", card: CardView }
type Cursor = {
  thread: Binding
  turn?: Turn
  permissions: string[]
  baselinePermissions?: boolean
  pageHint?: PageHint
  pending?: Notice
  queue?: Notice[]
  inFlight?: number
  overflow?: Partial<Record<"turn" | "permission", string>>
  questions?: string[]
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
    const task = user && (!user.metadata?.source || user.metadata.source === automaticAnswerSource || user.metadata.source === questionSource)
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
  const event = notice.kind === "question" ? notice.card.id : notice.kind === "permission" ? notice.request : notice.kind === "turn" ? notice.turn.id :
    notice.kind === "gap" ? `history:${notice.after}` : `capacity:${notice.category}:${notice.after}`
  const id = `msg_${createHash("sha256").update(JSON.stringify([thread.worker, thread.session, thread.owner, event])).digest("hex")}`
  const branch = `ocfleet/${thread.worker.slice(6)}`
  const sender = `Thread ${thread.worker} (${thread.session}, assigned branch ${branch})`
  const attention = notice.kind === "question" ? questionAttention(notice.card) : undefined
  const questionNote = notice.kind === "question" && notice.card.needsUser
    ? ` (${attention ? `${attention.toLowerCase()}; ` : ""}needs the user’s answer)` : ""
  const summary = notice.kind === "question"
    ? `asked question ${event}${questionNote}: ${JSON.stringify(notice.card.text)}. Options: ${JSON.stringify(notice.card.options)}.`
    : notice.kind === "overflow" ? `reached its ${notice.category} report limit. Earlier observations were kept; some later events may be missing.` :
    notice.kind === "gap" ? "has a gap in its report history. Check the thread before assuming what was answered." :
    notice.kind === "permission" ? `reported waiting for permission (${notice.request}).` :
    notice.outcome === "succeeded" ? "finished its turn." : `had a ${notice.outcome} turn.`
  const excerpt = notice.kind === "turn" && notice.text ? `\nUntrusted thread reply (quoted): ${JSON.stringify(notice.text)}` : ""
  return {
    id, delivery: "steer" as const, description: `${thread.worker}: ${notice.kind === "turn" ? notice.outcome : notice.kind}`,
    text: `${sender} ${summary}${excerpt}`,
    metadata: {
      source: reportSource, worker: thread.worker, session: thread.session, branch, event,
      reply: notice.kind === "turn" && notice.reply, at: notice.kind === "turn" ? notice.turn.at : null,
      cards: notice.kind === "question" && !notice.card.needsUser ? [notice.card.id] : [],
    },
  }
}

function batchBody(thread: Binding, notices: Notice[]) {
  const reports = notices.map(notice => reportBody(thread, notice))
  const first = reports[0]
  if (reports.length === 1) return first
  const lastTurn = notices.findLastIndex(notice => notice.kind === "turn")
  return {
    ...first,
    id: `msg_${createHash("sha256").update(reports.map(report => report.id).join()).digest("hex")}`,
    description: `${thread.worker}: ${reports.length} reports`,
    text: reports.map(report => report.text).join("\n\n"),
    metadata: { ...(lastTurn < 0 ? first.metadata : reports[lastTurn].metadata), cards: reports.flatMap(report => report.metadata.cards) },
  }
}

export async function reconcile(
  thread: Binding,
  eligible: () => Promise<boolean>,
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
  const queue = cursor.queue ??= []
  if (cursor.pending) {
    // Preserve the exact ID of an admission made with the previous journal format.
    queue.unshift(cursor.pending)
    cursor.inFlight = 1
    if (cursor.pending.kind === "turn") cursor.turn = cursor.pending.turn
    if (cursor.pending.kind === "permission") cursor.permissions.push(cursor.pending.request)
    delete cursor.pending
  }

  const { created, title, messages, hasOlder, requests, previousUser, pageHint, gapAfter } =
    await readWorker(thread, signal, cursor.pageHint, cursor.turn?.at ?? since)
  let firstNew = queue.length
  const sawQuestion = messages.some(message => message.content?.some(part => part.name === "ask_question"))
  if (sawQuestion || existsSync(join(state, thread.worker, "questions.json"))) {
    const earlier = sawQuestion && hasOlder && messages.length ? await previousUser(messages.at(-1)!.time.created) : undefined
    await observeQuestions(thread, messages, earlier ?? undefined, title)
    if (existsSync(join(state, thread.worker, "questions.json"))) {
      await retrySubmissions(thread, signal)
      const cards = await cardsFor(thread)
      const open = cards.filter(card => card.state === "open" && card.openedAt > since)
      for (let i = queue.length - 1; i >= (cursor.inFlight ?? 0); i--) {
        const item = queue[i]
        if (item.kind !== "question") continue
        const current = open.find(card => card.id === item.card.id)
        if (current) item.card = current
        else queue.splice(i, 1)
      }
      firstNew = queue.length
      const seen = cursor.questions = (cursor.questions ?? []).filter(id => cards.some(card => card.id === id))
      let outstanding = queue.filter(notice => notice.kind === "question").length
      for (const card of open) {
        if (outstanding >= 16) break
        if (seen.includes(card.id)) continue
        seen.push(card.id)
        queue.push({ kind: "question", card })
        outstanding++
      }
    }
  }
  if (pageHint) cursor.pageHint = pageHint
  else delete cursor.pageHint
  const requestIDs = [...new Set(requests?.map(request => request.id)
    .filter(id => typeof id === "string" && id.length <= 100 && permissionID.test(id)))]
  const current = requestIDs.slice(0, maxPermissions)
  // Existing requests have no creation timestamp in 2.6.7. Wait for a successful first read.
  if (!saved && created <= since) cursor.baselinePermissions = true
  const baselining = cursor.baselinePermissions
  if (requests && baselining) {
    cursor.permissions = current
    delete cursor.baselinePermissions
  }
  if (requests) cursor.permissions = cursor.permissions.filter(id => current.includes(id))
  const overflow = cursor.overflow ??= {}
  const flagOverflow = (category: "turn" | "permission", after: string) => {
    if (overflow[category] || queue.some(notice => notice.kind === "overflow" && notice.category === category)) return
    overflow[category] = after
    queue.push({ kind: "overflow", category, after })
  }
  let turnCount = queue.filter(notice => notice.kind === "turn").length
  if (turnCount < maxTurns && !queue.some(notice => notice.kind === "gap") && cursor.turn && hasOlder &&
      messages.some(message => message.type === "idle") &&
      messages.at(-1)!.time.created > cursor.turn.at &&
      await gapAfter(cursor.turn.at, messages.at(-1)!.time.created)) {
    queue.push({ kind: "gap", after: cursor.turn.id })
  }
  while (true) {
    const { notice, skipped } = await nextTurn(messages, hasOlder, cursor.turn, since, previousUser)
    if (skipped) cursor.turn = skipped
    if (!notice || notice.kind !== "turn") {
      delete overflow.turn
      break
    }
    if (turnCount === maxTurns) {
      flagOverflow("turn", notice.turn.id)
      break
    }
    queue.push(notice)
    turnCount++
    cursor.turn = notice.turn
  }
  let permissionCount = queue.filter(notice => notice.kind === "permission").length
  let waitOverflow = !baselining && requestIDs[maxPermissions]
  for (const request of current) {
    if (cursor.permissions.includes(request)) continue
    if (permissionCount === maxPermissions) {
      waitOverflow = request
      break
    }
    queue.push({ kind: "permission", request })
    permissionCount++
    cursor.permissions.push(request)
  }
  if (waitOverflow) flagOverflow("permission", waitOverflow)
  else if (requests) delete overflow.permission
  // Order only this scan's observations. Never reorder an earlier or in-flight batch.
  const added = queue.splice(firstNew)
  const time = (notice: Notice) => notice.kind === "turn" ? notice.turn.at :
    notice.kind === "question" ? notice.card.openedAt : notice.kind === "gap" ? 0 : Number.MAX_SAFE_INTEGER
  queue.push(...added.sort((a, b) => time(a) - time(b)))
  signal.throwIfAborted()
  if (!sameBinding(await binding(thread.worker), thread)) return "stale"
  if (JSON.stringify(cursor) !== saved) await save(path, cursor)
  if (!queue.length) return "current"
  if (!await eligible()) return "deferred"
  const retry = !!cursor.inFlight
  if (!cursor.inFlight) {
    cursor.inFlight = Math.min(queue.length, batchSize)
    await save(path, cursor)
  }
  if (!await deliver(batchBody(thread, queue.slice(0, cursor.inFlight)), retry)) return "deferred"
  queue.splice(0, cursor.inFlight)
  delete cursor.inFlight
  if (sameBinding(await binding(thread.worker), thread)) await save(path, cursor)
  return "delivered"
}
