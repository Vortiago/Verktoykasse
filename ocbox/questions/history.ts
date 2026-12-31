import type { Message, readWorker } from "../background/worker.ts"
import type { CardView } from "./state.ts"

export const textLimit = 1600
const conversationLimit = 20
const historyPages = 4

export function messageText(message: Message) {
  if (message.type === "user") return message.text ?? ""
  if (message.type === "assistant") {
    return message.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? ""
  }
  return ""
}

export function displayText(text: string) {
  const clean = text.replace(/[\p{Cc}\p{Cf}]/gu, char => "\n\t".includes(char) ? char : "").trim()
  return clean.length > textLimit ? `${clean.slice(0, textLimit)}…` : clean
}

// OpenCode 2.6.7 persists background shell notifications as synthetic
// messages. This identifies a completion shape, never a prompt's sender.
export function isShellCompletion(message: Message) {
  const meta = message.metadata
  return message.type === "synthetic" && meta?.source === "shell" &&
    typeof meta.shellID === "string" && /^sh_[A-Za-z0-9]+$/.test(meta.shellID) &&
    (meta.state === "completed" || meta.state === "error" || meta.state === "cancelled")
}

// The filtered user and idle pages establish a turn boundary when hundreds of
// assistant tool steps have pushed the opening prompt out of the mixed window.
export function priorTurnInput(oldest: Message, inputs: readonly Message[], idles: readonly Message[], olderIdles: boolean) {
  const before = oldest.time.created
  if (oldest.type === "user" || (oldest.type === "synthetic" && !isShellCompletion(oldest)) ||
      inputs.some(input => input.time.created === before) ||
      idles.some(idle => idle.time.created === before && idle.id !== oldest.id)) return
  const user = inputs.find(message => message.time.created < before)
  const idle = idles.find(message => message.time.created < before)
  if (user?.type === "user" && !inputs.some(input => input.type === "synthetic" && input.time.created === user.time.created) &&
      (idle ? idle.time.created < user.time.created : !olderIdles)) return user
}

function hasCompletedText(messages: readonly Message[]) {
  let completed = false
  for (const message of messages) {
    if (message.type === "idle") completed = message.outcome === "succeeded"
    else if (message.type === "user" || (message.type === "synthetic" && !isShellCompletion(message))) completed = false
    else if (completed && messageText(message).trim()) return true
  }
  return false
}

export async function readDisplayHistory(worker: Awaited<ReturnType<typeof readWorker>>, signal: AbortSignal, exchange = false) {
  signal = AbortSignal.any([signal, AbortSignal.timeout(3_000)])
  const { history, readMessages } = worker
  const messages = [...worker.messages]
  let next = history.next
  let incomplete = !history.mixed
  const typed = (type: "user" | "idle" | "synthetic") => readMessages(new URLSearchParams({ type, order: "desc", limit: "32" }), signal)
    .then(result => ({ ...result, data: result.data.filter(message => message.type === type) })).catch(() => undefined)
  const users = typed("user")
  const idles = exchange ? typed("idle") : undefined
  const synthetics = exchange ? typed("synthetic") : undefined
  for (let page = 1; next && page < historyPages; page++) {
    if (exchange ? hasCompletedText(messages) : messages.filter(message => messageText(message).trim()).length >= conversationLimit) break
    const result = await readMessages(new URLSearchParams({ cursor: next, limit: String(history.limit) }), signal).catch(() => undefined)
    if (!result || result.cursor?.next === next) { incomplete = true; break }
    messages.push(...result.data)
    next = result.cursor?.next
  }
  const [userPage, idlePage, syntheticPage] = await Promise.all([users, idles, synthetics])
  const oldest = messages.at(-1)
  const input = next && oldest && userPage && idlePage && syntheticPage
    ? priorTurnInput(oldest, [...userPage.data, ...syntheticPage.data.filter(message => !isShellCompletion(message))]
      .sort((a, b) => b.time.created - a.time.created),
      idlePage.data, !!idlePage.cursor?.next) : undefined
  const prefix = input && (!syntheticPage?.cursor?.next ||
    (syntheticPage.data.at(-1)?.time.created ?? Infinity) < input.time.created) ? input : undefined
  return { messages, users: userPage?.data ?? [], prefix,
    incomplete: incomplete || !userPage || (exchange && (!idlePage || !syntheticPage)), older: !!next || !!userPage?.cursor?.next }
}

export function conversationRows(messages: readonly Message[], users: readonly Message[], cards: readonly CardView[]) {
  const authors = new Map(cards.flatMap(card => card.answer ? [[card.answer.promptID, card.answer.author] as const] : []))
  const combined = new Map([...messages, ...users].map(message => [message.id, message]))
  const visible = [...combined.values()].sort((a, b) => b.time.created - a.time.created).flatMap(message => {
    const text = displayText(messageText(message))
    if (!text) return []
    const author = authors.get(message.id)
    const role = message.type === "assistant" ? "Thread" : author === "coordinator" ? "Coordinator" : author === "user" ? "User" : "Input"
    return [{ id: message.id, role, text }]
  })
  return { rows: visible.slice(0, conversationLimit).reverse(), older: visible.length > conversationLimit }
}
