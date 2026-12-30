// Trusted host interactions share the worker binding and native prompt admission.
import { randomUUID } from "node:crypto"
import { readWorker } from "../background/worker.ts"
import type { Binding } from "../background/records.ts"
import { invoke, launcherPath, type Target } from "../threads.ts"
import { cardsFor, forgetSubmission, observeQuestions, optionsInText, ownedThread, ownedThreads, pendingSubmissions, submit } from "./state.ts"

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

export async function threadView(owner: string, target: Target, signal: AbortSignal) {
  const thread = await ownedThread(owner, target)
  const worker = await readWorker(thread, signal, undefined, Date.now()).catch(() => undefined)
  if (!worker) return { cards: await cardsFor(thread), conversation: [], connected: false }
  const { messages, hasOlder, previousUser } = worker
  const earlier = hasOlder && messages.length && messages.some(message => message.content?.some(part => part.name === "ask_question"))
    ? await previousUser(messages.at(-1)!.time.created) : undefined
  await observeQuestions(thread, messages, earlier || undefined)
  await retrySubmissions(thread, signal)
  return {
    cards: await cardsFor(thread),
    connected: true,
    conversation: messages.filter(message => message.type === "user" || message.type === "assistant")
      .slice(0, 20).reverse().map(message => ({
        id: message.id, role: message.type,
        text: (message.text ?? message.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "")
          .slice(0, 1600).replace(/[\p{Cc}\p{Cf}]/gu, char => "\n\t".includes(char) ? char : ""),
      })).filter(message => message.text),
  }
}

export async function coordinatorCards(owner: string) {
  const items = []
  for (const thread of await ownedThreads(owner)) {
    try {
      for (const card of await cardsFor(thread)) items.push({ card, target: { worker: thread.worker, session: thread.session } })
    } catch { /* A changed binding must not hide other threads. */ }
  }
  return items
}

export function draftID() { return randomUUID() }

export async function threadChat(owner: string, target: Target, key: string, text: string, displayed?: string[]) {
  if (!text.trim() || text.length > 24_000 || text.includes("\0")) throw new Error("Expected a message of 1 to 24000 characters")
  const thread = await ownedThread(owner, target)
  const cards = await cardsFor(thread)
  const candidates = displayed ? cards.filter(card => displayed.includes(card.id)).map(card => ({ ...card, state: "open" as const })) : cards
  const choices = optionsInText(text, candidates)
  const id = await submit(thread, { key: `chat:${key}`, text, choices, author: "user", ordinary: true })
  if (id) await deliverSubmission(thread, id)
}

export async function userChoice(owner: string, target: Target, card: string, option: string) {
  const thread = await ownedThread(owner, target)
  const id = await submit(thread, { key: `click:${card}:${option}`, choices: [{ id: card, option }], author: "user" })
  if (id) await deliverSubmission(thread, id)
}

export async function coordinatorChat(owner: string, messageID: string, text: string) {
  if (!text || text.length > 24_000) return
  const visible = await coordinatorCards(owner)
  const matches = optionsInText(text, visible.map(item => item.card))
  const perWorker = new Map<string, { target: Target, choices: typeof matches }>()
  for (const match of matches) {
    const { target } = visible.find(item => item.card.id === match.id)!
    if (!perWorker.has(target.worker)) perWorker.set(target.worker, { target, choices: [] })
    perWorker.get(target.worker)!.choices.push(match)
  }
  for (const { target, choices } of perWorker.values()) {
    try {
      const thread = await ownedThread(owner, target)
      const id = await submit(thread, { key: `coordinator-chat:${messageID}`, text, choices, author: "user", ordinary: true })
      if (id) await deliverSubmission(thread, id)
    } catch {
      // OpenCode still admits the complete human input in their Coordinator conversation.
    }
  }
}
