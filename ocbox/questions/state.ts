// The host owns question records and the first accepted answer.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { binding, optional, sameBinding, save, state, workerID, type Binding } from "../background/records.ts"
import type { Message } from "../background/worker.ts"
import { checkQuestion } from "./worker/shape.ts"

export const questionSource = "ocfleet.question-answer"
export type Card = {
  id: string
  text: string
  options: string[]
  openedAt: number
  needsUser: boolean
  answer?: { option: string, author: "user" | "coordinator", at: number, promptID: string }
}
type Prompt = { id: string, text: string, metadata: { source?: string, author: string } }
type Ledger = {
  thread: Binding, cards: Card[], deliveries: Record<string, { at: number, body: Prompt }>,
  prunedThrough?: number, lastHumanInput?: number, lastAutomaticAnswer?: number,
}
type Assignment = { resolvedAt?: number, lastResolvedAt?: number, lastTrustedInputAt?: number }
export type CardView = Card & { state: "open" | "answered" | "retired" }

function identity(prefix: string, thread: Binding, key: string) {
  const hash = createHash("sha256").update(JSON.stringify([thread.worker, thread.session, thread.owner, key])).digest("hex")
  return `${prefix}_${hash}`
}

async function locked<T>(path: string, operation: () => Promise<T>) {
  // Use the launcher's lock so answers, retirement and ordinary sends have one order.
  for (let attempt = 0; attempt < 40; attempt++) {
    const child = spawn("bash", ["-c", 'exec 8>"$1"; flock -n 8 || exit 75; echo locked; cat >/dev/null', "_", path],
      { stdio: ["pipe", "pipe", "ignore"] })
    child.stdin.on("error", () => {}) // A failed lock can close the pipe first.
    const closed = once(child, "close")
    try {
      const ready = await Promise.race([once(child.stdout, "data").then(() => true), closed.then(() => false)])
      if (ready) return await operation()
    } finally {
      child.stdin.end()
      await closed
    }
    await delay(25)
  }
  throw new Error("Another thread update is pending")
}

async function snapshot(thread: Binding) {
  if (!sameBinding(await binding(thread.worker), thread)) throw new Error("The thread binding changed")
  const directory = join(state, thread.worker)
  const [raw, meta] = await Promise.all([
    optional(readFile(join(directory, "questions.json"), "utf8")),
    readFile(join(directory, "metadata.json"), "utf8"),
  ])
  const ledger: Ledger = raw ? JSON.parse(raw) : { thread, cards: [], deliveries: {} }
  const assignment: Assignment = JSON.parse(meta)
  if (!sameBinding(ledger.thread, thread) || !sameBinding(await binding(thread.worker), thread)) {
    throw new Error("The question record no longer belongs to this thread")
  }
  return { ledger, assignment }
}

function view(card: Card, assignment: Assignment): CardView {
  const retired = !!assignment.resolvedAt || card.openedAt <= (assignment.lastResolvedAt ?? 0)
  return { ...card, state: card.answer ? "answered" : retired ? "retired" : "open" }
}

async function update<T>(thread: Binding, action: (ledger: Ledger, assignment: Assignment) => T) {
  const directory = join(state, thread.worker)
  return locked(join(directory, "thread.lock"), async () => {
    const { ledger, assignment } = await snapshot(thread)
    const before = JSON.stringify(ledger)
    const result = action(ledger, assignment)
    if (!sameBinding(await binding(thread.worker), thread)) throw new Error("The thread binding changed")
    if (before !== JSON.stringify(ledger)) await save(join(directory, "questions.json"), ledger)
    return result
  })
}

export async function ownedThread(owner: string, target: { worker: string, session: string }) {
  const thread = await binding(target.worker)
  if (!thread || thread.owner !== owner || thread.session !== target.session) throw new Error("That thread does not belong to this session")
  return thread
}

export async function ownedThreads(owner: string) {
  const threads: Binding[] = []
  for (const worker of await optional(readdir(state)) ?? []) {
    if (!workerID.test(worker) || !existsSync(join(state, worker, "questions.json"))) continue
    const thread = await binding(worker)
    if (thread?.owner === owner) threads.push(thread)
  }
  return threads
}

export async function cardsFor(thread: Binding) {
  const { ledger, assignment } = await snapshot(thread)
  return ledger.cards.map(card => view(card, assignment))
}

export async function observeQuestions(thread: Binding, messages: Message[], earlierUser?: Message) {
  const observations: { question: ReturnType<typeof checkQuestion>, call: string, at: number, user?: Message }[] = []
  let user = earlierUser
  for (const message of [...messages].reverse()) {
    if (message.type === "user") user = message
    if (message.type !== "assistant") continue
    for (const part of message.content ?? []) {
      if (part.type !== "tool" || part.name !== "ask_question" || !part.id ||
          !/^[\w-]{1,128}$/.test(part.id) || part.state?.status !== "completed") continue
      const output = part.state.content?.find(item => item.type === "text")?.text
      if (!output || output.length > 8_192) continue
      try {
        observations.push({ question: checkQuestion(JSON.parse(output)), call: `${message.id}/${part.id}`, at: message.time.created, user })
      } catch { /* A malformed worker record is not a question. */ }
    }
  }
  if (!observations.length) return
  await update(thread, (ledger, assignment) => {
    for (const { question, call, at, user } of observations) {
      if (!question || assignment.resolvedAt || at <= Math.max(assignment.lastResolvedAt ?? 0, ledger.prunedThrough ?? 0)) continue
      const id = identity("card", thread, call)
      if (ledger.cards.some(card => card.id === id)) continue
      if (ledger.cards.length >= 64) {
        const oldestClosed = ledger.cards.findIndex(card => view(card, assignment).state !== "open")
        if (oldestClosed < 0) break
        ledger.prunedThrough = Math.max(ledger.prunedThrough ?? 0, ledger.cards[oldestClosed].openedAt)
        ledger.cards.splice(oldestClosed, 1)
      }
      const automaticOrigin = ledger.cards.some(card => card.answer?.author === "coordinator" && card.answer.promptID === user?.id)
      const lastHuman = Math.max(ledger.lastHumanInput ?? 0, assignment.lastTrustedInputAt ?? 0)
      const unansweredExchange = ledger.lastAutomaticAnswer && ledger.lastAutomaticAnswer <= at && ledger.lastAutomaticAnswer >= lastHuman
      ledger.cards.push({ ...question, id, openedAt: at, needsUser: !user || automaticOrigin || !!unansweredExchange })
    }
  })
}

export function optionsInText(text: string, cards: CardView[]) {
  const open = cards.filter(card => card.state === "open")
  const line = text.trim().toLowerCase().replace(/[.!]$/, "")
  if (line === "yes to all") {
    const yes = open.map(card => ({ id: card.id, option: card.options.find(option => option.toLowerCase() === "yes") }))
    return yes.every(item => item.option !== undefined) ? yes.map(item => ({ id: item.id, option: item.option! })) : []
  }
  // Accept clear choices, not guesses about conversational text or negative/alternative choices.
  const requested = line.replace(/^(?:use|choose|keep|pick|go with)\s+/, "")
  const matches = open.flatMap(card => card.options.flatMap(option => {
    const label = option.toLowerCase()
    if (label === "yes" || label === "no") return requested === label ? [{ id: card.id, option }] : []
    return requested === label || requested.startsWith(`${label} for `) || requested.startsWith(`${label} and `)
      ? [{ id: card.id, option }] : []
  }))
  if (matches.length !== 1 || /\b(?:not|or|instead of)\b/.test(line)) return []
  const match = matches[0]
  const alternatives = open.find(card => card.id === match.id)!.options.filter(option => option !== match.option)
  if (alternatives.some(option => {
    const token = option.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return new RegExp(`(^|[^\\p{L}\\p{N}])${token}(?=$|[^\\p{L}\\p{N}])`, "u").test(requested)
  })) return []
  return matches
}

export async function submit(thread: Binding, input: {
  key: string
  text?: string
  choices: { id: string, option: string }[]
  author: "user" | "coordinator"
  ordinary?: boolean
}) {
  return update(thread, (ledger, assignment) => {
    for (const [id, request] of Object.entries(ledger.deliveries)) {
      if (request.at <= (assignment.lastResolvedAt ?? 0)) delete ledger.deliveries[id]
    }
    const id = identity("msg", thread, input.key)
    if (ledger.deliveries[id]) return id
    if (ledger.cards.some(card => card.answer?.promptID === id)) return
    if (assignment.resolvedAt) throw new Error("The assignment is resolved; reopen it explicitly first")
    const selected = input.choices.flatMap(choice => {
      const card = ledger.cards.find(item => item.id === choice.id)
      if (!card || view(card, assignment).state !== "open" || !card.options.includes(choice.option) ||
          (input.author === "coordinator" && card.needsUser)) return []
      return [{ card, option: choice.option }]
    })
    if (selected.length !== input.choices.length) throw new Error("A question is no longer open or needs the user’s answer")
    if (!selected.length && !input.ordinary) return
    if (Object.keys(ledger.deliveries).length >= 32) throw new Error("Too many thread submissions are awaiting delivery")
    const at = Date.now()
    if (input.author === "coordinator") ledger.lastAutomaticAnswer = at
    else ledger.lastHumanInput = at
    for (const { card, option } of selected) card.answer = { option, author: input.author, at, promptID: id }
    const answers = selected.map(({ card, option }) => `${card.text} → ${option}`).join("\n")
    const text = input.ordinary ? input.text! :
      [input.text, answers && `Accepted answer${selected.length === 1 ? "" : "s"} from ${input.author === "user" ? "the user" : "Coordinator"}:\n${answers}`].filter(Boolean).join("\n\n")
    ledger.deliveries[id] = { at, body: { id, text, metadata: { source: questionSource, author: input.author } } }
    return id
  })
}

export async function pendingSubmissions(thread: Binding) {
  const { ledger, assignment } = await snapshot(thread)
  return Object.entries(ledger.deliveries).filter(([, request]) =>
    !assignment.resolvedAt && request.at > (assignment.lastResolvedAt ?? 0)).map(([id]) => id)
}

export async function forgetSubmission(thread: Binding, id: string) {
  await update(thread, ledger => { delete ledger.deliveries[id] })
}
