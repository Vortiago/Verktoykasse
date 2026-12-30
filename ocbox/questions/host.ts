// Trusted host interactions share the worker binding and native prompt admission.
import { randomUUID } from "node:crypto"
import { readdir } from "node:fs/promises"
import { readWorker } from "../background/worker.ts"
import { optional, state, workerID, type Binding } from "../background/records.ts"
import { invoke, launcherPath, type Target } from "../threads.ts"
import { cardsFor, forgetSubmission, observeQuestions, optionsInText, ownedThread, ownedThreads, pendingSubmissions, submit, titledCardsFor } from "./state.ts"

export const visibleQuestionLimit = 4
export const chatCandidateKey = "ocfleet.question-candidate"

export async function deliverSubmission(thread: Binding, id: string, signal?: AbortSignal) {
  const reply = await invoke(launcherPath, { sessionID: thread.owner, signal }, thread.session, ["question-send", thread.worker, id])
  if (reply.id !== id || reply.sessionID !== thread.session) throw new Error("Could not confirm thread submission")
  await forgetSubmission(thread, id)
}

export async function retrySubmissions(thread: Binding, signal?: AbortSignal) {
  for (const id of (await pendingSubmissions(thread)).slice(0, 4)) {
    try { await deliverSubmission(thread, id, signal) } catch { break }
  }
}

async function discover(thread: Binding, signal: AbortSignal) {
  const worker = await readWorker(thread, signal, undefined, Date.now()).catch(() => undefined)
  if (!worker) return
  const { messages, hasOlder, previousUser } = worker
  const earlier = hasOlder && messages.length && messages.some(message => message.content?.some(part => part.name === "ask_question"))
    ? await previousUser(messages.at(-1)!.time.created) : undefined
  await observeQuestions(thread, messages, earlier || undefined, worker.title)
  return worker
}

export async function threadView(owner: string, target: Target, signal: AbortSignal) {
  const thread = await ownedThread(owner, target)
  const worker = await discover(thread, signal)
  if (!worker) return { cards: await cardsFor(thread), conversation: [], connected: false }
  await retrySubmissions(thread, signal)
  const cards = await cardsFor(thread)
  const authors = new Map(cards.flatMap(card => card.answer ? [[card.answer.promptID, card.answer.author] as const] : []))
  return {
    cards,
    connected: true,
    conversation: worker.messages.filter(message => message.type === "user" || message.type === "assistant")
      .slice(0, 20).reverse().map(message => ({
        id: message.id, role: message.type === "assistant" ? "Thread" :
          authors.get(message.id) === "coordinator" ? "Coordinator" :
          authors.get(message.id) === "user" ? "User" :
          message.metadata?.source === "ocfleet.question-answer" || message.metadata?.source === "ocfleet.coordinator-answer"
            ? "Forwarded input" : "Input",
        text: (message.text ?? message.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "")
          .slice(0, 1600).replace(/[\p{Cc}\p{Cf}]/gu, char => "\n\t".includes(char) ? char : ""),
      })).filter(message => message.text),
  }
}

export async function coordinatorCards(owner: string) {
  const items = []
  for (const thread of await ownedThreads(owner)) {
    try {
      const { title, cards } = await titledCardsFor(thread)
      for (const card of cards) items.push({ card, title, target: { worker: thread.worker, session: thread.session } })
    } catch { /* A changed binding must not hide other threads. */ }
  }
  return items.sort((a, b) => (a.card.discoveredAt ?? a.card.openedAt) - (b.card.discoveredAt ?? b.card.openedAt) ||
    a.card.id.localeCompare(b.card.id))
}

export async function refreshCoordinatorCards(owner: string, signal: AbortSignal, offset = 0) {
  // Rotate through bounded batches; a slow or missing worker cannot hide saved cards.
  const workers = (await optional(readdir(state)) ?? []).filter(name => workerID.test(name)).sort()
  const next = offset < workers.length ? offset : 0
  const threads = await ownedThreads(owner, workers.slice(next, next + 8))
  await Promise.allSettled(threads.map(thread => discover(thread, AbortSignal.any([signal, AbortSignal.timeout(2_000)]))))
  return { cards: await coordinatorCards(owner), next: next + 8 }
}

export function draftID() { return randomUUID() }

export async function threadChat(owner: string, target: Target, key: string, text: string, displayed?: string[]) {
  if (!text.trim() || text.length > 24_000 || text.includes("\0")) throw new Error("Expected a message of 1 to 24000 characters")
  const thread = await ownedThread(owner, target)
  const cards = await cardsFor(thread)
  const candidates = displayed ? cards.filter(card => displayed.includes(card.id)).map(card => ({ ...card, state: "open" as const })) : cards
  const choices = optionsInText(text, candidates)
  const id = await submit(thread, { key: `chat:${key}`, text, choices, author: "user", ordinary: true, reopen: true })
  if (id) await deliverSubmission(thread, id)
}

export async function userChoice(owner: string, target: Target, card: string, option: string) {
  const thread = await ownedThread(owner, target)
  const id = await submit(thread, { key: `click:${card}:${option}`, choices: [{ id: card, option }], author: "user" })
  if (id) await deliverSubmission(thread, id)
}

export async function coordinatorChat(owner: string, messageID: string, text: string, admittedAt: number) {
  const forwarded = new Set<string>()
  if (!text || text.length > 24_000) return forwarded
  const cards = await coordinatorCards(owner)
  for (const { card, target } of cards) if (card.answer?.origin === messageID) forwarded.add(target.worker)
  if (forwarded.size) return forwarded
  const open = cards.filter(item => item.card.state === "open" &&
    (item.card.discoveredAt ?? item.card.openedAt) <= admittedAt)
  const visible = open.slice(0, visibleQuestionLimit)
  const matches = optionsInText(text, open.map(item => item.card), "coordinator")
  if (matches.some(match => !visible.some(item => item.card.id === match.id))) return forwarded
  const perWorker = new Map<string, { target: Target, choices: typeof matches }>()
  for (const match of matches) {
    const { target } = visible.find(item => item.card.id === match.id)!
    if (!perWorker.has(target.worker)) perWorker.set(target.worker, { target, choices: [] })
    perWorker.get(target.worker)!.choices.push(match)
  }
  for (const { target, choices } of perWorker.values()) {
    try {
      const thread = await ownedThread(owner, target)
      const ordinary = perWorker.size === 1
      const id = await submit(thread, { key: `coordinator-chat:${messageID}`, text: ordinary ? text : undefined,
        choices, author: "user", ordinary, origin: messageID })
      if (id) {
        forwarded.add(target.worker)
        await deliverSubmission(thread, id)
      }
    } catch {
      // OpenCode still admits the complete human input in their Coordinator conversation.
    }
  }
  return forwarded
}

export async function alreadyForwarded(owner: string, target: Target, messageID: string) {
  const thread = await ownedThread(owner, target)
  return (await cardsFor(thread)).some(card => card.answer?.origin === messageID)
}
