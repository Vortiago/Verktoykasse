// Trusted host interactions share the worker binding and native prompt admission.
import { randomUUID } from "node:crypto"
import { readWorker } from "../background/worker.ts"
import type { Binding } from "../background/records.ts"
import { invoke, launcherPath, type Target } from "../threads.ts"
import { exchangeRows, recordedAdmissions, type legacyAdmissions } from "./exchange.ts"
import { conversationRows, readDisplayHistory } from "./history.ts"
import { cardsFor, forgetSubmission, isBulkAnswer, observeQuestions, optionsInText, ownedThread, ownedThreads, ownedWorkerIDs, pendingSubmissions, submit, titledCardsFor, visibleQuestionLimit } from "./state.ts"

export const chatCandidateKey = "ocfleet.question-candidate"
const openThreadViews = new Set<string>()
const discoveries = new Map<string, ReturnType<typeof discover>>()

export function trackThreadView(owner: string, worker: string) {
  const key = `${owner}/${worker}`
  openThreadViews.add(key)
  return () => { openThreadViews.delete(key) }
}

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

function discoverForDisplay(thread: Binding, signal: AbortSignal) {
  const key = `${thread.owner}/${thread.worker}/${thread.session}/${thread.container}`
  const pending = discoveries.get(key)
  if (pending) return pending
  const work = discover(thread, AbortSignal.any([signal, AbortSignal.timeout(2_000)]))
    .finally(() => discoveries.delete(key))
  discoveries.set(key, work)
  return work
}

export async function threadView(owner: string, target: Target, signal: AbortSignal) {
  const thread = await ownedThread(owner, target)
  const worker = await discoverForDisplay(thread, signal)
  const history = worker && await readDisplayHistory(worker, signal)
  const cards = await cardsFor(thread)
  signal.throwIfAborted()
  const conversation = conversationRows(history?.messages ?? [], history?.users ?? [], cards)
  return {
    cards, binding: thread.container, connected: !!worker, conversation: conversation.rows,
    older: conversation.older || !!history?.older, incomplete: !!history?.incomplete,
  }
}

export async function threadExchange(owner: string, target: Target, signal: AbortSignal, historyReader: ReturnType<typeof legacyAdmissions>) {
  const thread = await ownedThread(owner, target)
  const [history, { recorded, legacy }] = await Promise.all([
    discoverForDisplay(thread, signal).then(async worker => worker && readDisplayHistory(worker, signal, true)),
    (async () => {
      const recorded = await recordedAdmissions(thread)
      const legacy = recorded.entries.some(entry => entry.kind === "Assignment") ? undefined : await historyReader(thread, signal)
      return { recorded, legacy }
    })(),
  ])
  const entries = [...recorded.entries, ...(legacy?.entries ?? [])]
  // Prefer authenticated tool provenance if the same launch was also found in an old receipt.
  const assignment = entries.find(entry => entry.kind === "Assignment") ??
    entries.find(entry => entry.kind === "Recorded assignment")
  const admissions = [...(assignment ? [assignment] : []), ...entries.filter(entry => entry.kind === "Follow-up")]
  const cards = await cardsFor(thread) // Recheck the full ownership binding after reading both histories.
  signal.throwIfAborted()
  return {
    rows: exchangeRows(admissions, history?.messages ?? [], cards, history?.users, history?.prefix),
    binding: thread.container, workerHistoryGap: !history || history.older || history.incomplete,
    connected: !!history, older: recorded.older || !!legacy?.older || !!history?.older,
    incomplete: recorded.incomplete || !!legacy?.incomplete || !!history?.incomplete,
  }
}

export async function coordinatorCards(owner: string, workers?: string[]) {
  const items = []
  for (const thread of await ownedThreads(owner, workers ?? await ownedWorkerIDs(owner), true)) {
    try {
      const { title, cards } = await titledCardsFor(thread)
      for (const card of cards) items.push({ card, title, target: { worker: thread.worker, session: thread.session } })
    } catch { /* A changed binding must not hide other threads. */ }
  }
  return items.sort((a, b) => (a.card.discoveredAt ?? a.card.openedAt) - (b.card.discoveredAt ?? b.card.openedAt) ||
    a.card.openedAt - b.card.openedAt || a.card.id.localeCompare(b.card.id))
}

export async function refreshCoordinatorCards(owner: string, signal: AbortSignal, offset = 0) {
  // Rotate through bounded batches; a slow or missing worker cannot hide saved cards.
  const workers = await ownedWorkerIDs(owner)
  const candidates = workers.filter(worker => !openThreadViews.has(`${owner}/${worker}`))
  const next = offset < candidates.length ? offset : 0
  const threads = await ownedThreads(owner, candidates.slice(next, next + 8))
  await Promise.allSettled(threads.map(thread => discoverForDisplay(thread, signal)))
  return { cards: await coordinatorCards(owner, workers), next: next + 8 }
}

export function draftID() { return randomUUID() }

export async function threadChat(owner: string, target: Target, key: string, text: string, displayed: string[]) {
  if (!text.trim() || text.length > 24_000 || text.includes("\0")) throw new Error("Expected a message of 1 to 24000 characters")
  const thread = await ownedThread(owner, target)
  if (isBulkAnswer(text) && !await discover(thread, AbortSignal.timeout(2_000))) {
    throw new Error("The thread is unavailable; could not verify the question group")
  }
  const id = await submit(thread, { key: `chat:${key}`, text, choices: [], draftCards: displayed,
    author: "user", ordinary: true, reopen: true })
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

export async function alreadyForwarded(owner: string, messageID: string) {
  return (await coordinatorCards(owner)).some(({ card }) => card.answer?.origin === messageID)
}
