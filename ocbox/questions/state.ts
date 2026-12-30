// The host owns question records and the first accepted answer.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { constants } from "node:fs"
import { lstat, open, readdir } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { optional, sameBinding, save, sessionID, state, workerID, type Binding } from "../background/records.ts"
import type { Message } from "../background/worker.ts"
import { checkQuestion } from "./worker/shape.ts"

export const questionSource = "ocfleet.question-answer"
export const visibleQuestionLimit = 4
export type Card = {
  id: string
  text: string
  options: string[]
  openedAt: number
  discoveredAt?: number
  needsUser: boolean
  answer?: { option: string, author: "user" | "coordinator", at: number, promptID: string, origin?: string }
}
type Prompt = { id: string, text: string, metadata: { source?: string, author: string } }
type Ledger = {
  thread: Binding, cards: Card[], deliveries: Record<string, { at: number, body: Prompt, reopen?: boolean }>,
  prunedThrough?: number, lastHumanInput?: number, lastAutomaticAnswer?: number,
  evidence?: Record<string, Evidence>,
  title?: string,
  received?: string[],
}
type Assignment = { resolvedAt?: number, lastResolvedAt?: number, lastTrustedInputAt?: number }
export type CardView = Card & { state: "open" | "answered" | "retired" }
export type Evidence = { kind: "instruction", messageID: string, text: string } | { kind: "branch", text: string }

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

async function recordFile(directory: string, name: string) {
  const file = await optional(open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))
  if (!file) return
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular host record")
    return await file.readFile("utf8")
  } finally { await file.close() }
}

async function recordOwner(worker: string) {
  const directory = join(state, worker)
  if (!workerID.test(worker) || !(await optional(lstat(directory)))?.isDirectory()) return
  const owner = (await recordFile(directory, "coordinator"))?.replace(/\n+$/, "")
  if (owner && sessionID.test(owner)) return owner
}

// Use the same host files and validation as the launcher. The coordinator file
// is only a prefilter; a card read or write still checks every binding field.
async function threadRecord(worker: string, expectedOwner: string) {
  const owner = await recordOwner(worker)
  if (!owner || owner !== expectedOwner) return
  const directory = join(state, worker)
  const [meta, containerFile] = await Promise.all([recordFile(directory, "metadata.json"), recordFile(directory, "container")])
  if (!meta || !containerFile) return
  const assignment = JSON.parse(meta)
  const container = containerFile.replace(/\n+$/, "")
  if (assignment?.worker !== worker || typeof assignment.session !== "string" || !sessionID.test(assignment.session) ||
      !/^[a-f0-9]{64}$/.test(container)) return
  const thread: Binding = { worker, owner, session: assignment.session, container }
  return { thread, assignment: assignment as Assignment }
}

async function snapshot(thread: Binding) {
  const record = await threadRecord(thread.worker, thread.owner)
  if (!record || !sameBinding(record.thread, thread)) throw new Error("The thread binding changed")
  const raw = await recordFile(join(state, thread.worker), "questions.json")
  const ledger: Ledger = raw ? JSON.parse(raw) : { thread, cards: [], deliveries: {} }
  const current = await threadRecord(thread.worker, thread.owner)
  if (!current || !sameBinding(ledger.thread, thread) || !sameBinding(current.thread, thread)) {
    throw new Error("The question record no longer belongs to this thread")
  }
  return { ledger, assignment: current.assignment }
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
    if (!sameBinding((await threadRecord(thread.worker, thread.owner))?.thread, thread)) throw new Error("The thread binding changed")
    if (before !== JSON.stringify(ledger)) await save(join(directory, "questions.json"), ledger)
    return result
  })
}

export async function ownedThread(owner: string, target: { worker: string, session: string }) {
  const thread = (await threadRecord(target.worker, owner))?.thread
  if (!thread || thread.session !== target.session) throw new Error("That thread does not belong to this session")
  return thread
}

export async function ownedWorkerIDs(owner: string) {
  if (!sessionID.test(owner)) return []
  const workers = []
  for (const worker of await optional(readdir(state)) ?? []) {
    if (await recordOwner(worker).catch(() => undefined) === owner) workers.push(worker)
  }
  return workers.sort()
}

export async function ownedThreads(owner: string, workers: string[], savedOnly = false) {
  const threads: Binding[] = []
  for (const worker of workers) {
    if (!workerID.test(worker)) continue
    try {
      if (savedOnly && !(await optional(lstat(join(state, worker, "questions.json"))))?.isFile()) continue
      const record = await threadRecord(worker, owner)
      if (record) threads.push(record.thread)
    } catch { /* A vanished or malformed record cannot hide other threads. */ }
  }
  return threads
}

export async function cardsFor(thread: Binding) {
  const { ledger, assignment } = await snapshot(thread)
  return ledger.cards.map(card => view(card, assignment))
}

export async function titledCardsFor(thread: Binding) {
  const { ledger, assignment } = await snapshot(thread)
  return { title: ledger.title ?? thread.worker, cards: ledger.cards.map(card => view(card, assignment)) }
}

export async function observeQuestions(thread: Binding, messages: Message[], earlierUser?: Message, title?: string) {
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
    if (title) ledger.title = title.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 72) || ledger.title
    for (const { question, call, at, user } of observations) {
      if (!question || assignment.resolvedAt || at <= Math.max(assignment.lastResolvedAt ?? 0, ledger.prunedThrough ?? 0)) continue
      const id = identity("card", thread, call)
      if (ledger.cards.some(card => card.id === id)) continue
      if (ledger.cards.length >= 64) {
        const oldestClosed = ledger.cards.findIndex(card => view(card, assignment).state !== "open")
        if (oldestClosed < 0) break
        ledger.prunedThrough = Math.max(ledger.prunedThrough ?? 0, ledger.cards[oldestClosed].openedAt)
        if (ledger.evidence) delete ledger.evidence[ledger.cards[oldestClosed].id]
        ledger.cards.splice(oldestClosed, 1)
      }
      const automaticOrigin = ledger.cards.some(card => card.answer?.author === "coordinator" && card.answer.promptID === user?.id)
      const lastHuman = Math.max(ledger.lastHumanInput ?? 0, assignment.lastTrustedInputAt ?? 0)
      const unansweredExchange = ledger.lastAutomaticAnswer && ledger.lastAutomaticAnswer <= at && ledger.lastAutomaticAnswer >= lastHuman
      ledger.cards.push({ ...question, id, openedAt: at, discoveredAt: Date.now(), needsUser: !user || automaticOrigin || !!unansweredExchange })
    }
  })
}

export function questionCode(card: CardView) { return `#${card.id.slice(-8)}` }
export function isBulkAnswer(text: string) { return /^yes\s+to\s+all\b/i.test(text.trimStart()) }

export function coordinatorCandidate(text: string) {
  return /#[a-f0-9]{8}\b/i.test(text) ||
    /^(?:use|choose|keep|pick|go with)\b/i.test(text.trimStart()) && questionSubject(text).length > 0
}

function tokens(text: string): string[] { return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [] }

export function questionSubject(text: string) {
  const phrase = text.match(/\bfor\s+(.+?)(?:\s+and\b|[.!?;,\n]|$)/i)?.[1] ?? ""
  return tokens(phrase).filter(word => !["the", "a", "an"].includes(word))
}

function about(card: CardView, subject: string[]) {
  const words = tokens(card.text)
  return subject.length > 0 && subject.every(word => words.includes(word))
}

export function optionsInText(text: string, cards: CardView[], scope: "coordinator" | "thread" = "thread") {
  let open = cards.filter(card => card.state === "open")
  let line = text.trim().toLowerCase().replace(/[.!]$/, "")
  const bulk = line.match(/^yes to all(?::\s*(#[a-f0-9]{8}(?:\s*,\s*#[a-f0-9]{8})*))?$/)
  if (bulk) {
    if (bulk[1]) {
      const codes = bulk[1].split(",").map(code => code.trim())
      if (new Set(codes).size !== codes.length || codes.length > visibleQuestionLimit) return []
      const named = codes.map(code => open.filter(card => questionCode(card) === code))
      if (named.some(matches => matches.length !== 1)) return []
      open = named.flat()
    } else if (scope === "coordinator" || open.length > visibleQuestionLimit) return []
    const yes = open.map(card => ({ id: card.id, option: card.options.find(option => option.toLowerCase() === "yes") }))
    return yes.every(item => item.option !== undefined) ? yes.map(item => ({ id: item.id, option: item.option! })) : []
  }
  const codes = line.match(/#[a-f0-9]{8}\b/g) ?? []
  if (codes.length > 1) return []
  const code = codes[0]
  if (code) {
    open = open.filter(card => questionCode(card) === code)
    if (open.length !== 1) return []
    line = line.replace(code, "").trim().replace(/[.!]$/, "")
  }
  const subject = questionSubject(line)
  if (subject.length) open = open.filter(card => about(card, subject))
  else if (scope === "coordinator" && !codes.length) return []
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

export function instructionEvidence(card: CardView, option: string, quote: string, history: { id: string, text: string }[]): Evidence | undefined {
  const index = history.findLastIndex(message => message.text.trim() === quote)
  if (index < 0 || !optionsInText(quote, [card], "coordinator").some(match => match.option === option)) return
  for (const message of history.slice(index + 1)) {
    const subject = questionSubject(message.text)
    const words = tokens(message.text)
    const mentionsChoice = card.options.some(label => tokens(label).some(word => words.includes(word)))
    const codes = message.text.match(/#[a-f0-9]{8}\b/gi) ?? []
    const relevant = codes.length ? codes.some(code => code.toLowerCase() === questionCode(card)) :
      subject.length ? about(card, subject) : mentionsChoice
    if (relevant && !optionsInText(message.text, [card], "coordinator").some(match => match.option === option)) return
  }
  return { kind: "instruction", messageID: history[index].id, text: quote }
}

function draftChoices(text: string, displayed: string[], cards: CardView[]) {
  const original = cards.filter(card => displayed.includes(card.id))
  if (original.length !== displayed.length) throw new Error("A question from this draft is no longer available")
  if (/^yes to all[.!]?$/i.test(text.trim())) {
    const open = cards.filter(card => card.state === "open")
    if (original.some(card => card.state !== "open") || open.length !== original.length) {
      throw new Error("The question group changed while you were typing. Review the cards before answering.")
    }
  }
  // Match against the first-edit group, even if one of those cards has since closed.
  const choices = optionsInText(text, original.map(card => ({ ...card, state: "open" })))
  if (!choices.length && isBulkAnswer(text)) {
    throw new Error("No unambiguous group to answer. Use a group of up to four open questions with a Yes option, or name its codes.")
  }
  return choices
}

export async function submit(thread: Binding, input: {
  key: string
  text?: string
  choices: { id: string, option: string }[]
  author: "user" | "coordinator"
  ordinary?: boolean
  reopen?: boolean
  evidence?: Evidence
  origin?: string
  draftCards?: string[]
}) {
  return update(thread, (ledger, assignment) => {
    const id = identity("msg", thread, input.key)
    const lastResolution = assignment.lastResolvedAt ?? assignment.resolvedAt ?? 0
    if ((ledger.deliveries[id]?.at ?? Infinity) <= lastResolution) throw new Error("A later resolution retired this submission")
    for (const [id, request] of Object.entries(ledger.deliveries)) {
      if (request.at <= lastResolution) {
        delete ledger.deliveries[id]
        ledger.received = [...(ledger.received ?? []), id].slice(-64)
      }
    }
    if (ledger.deliveries[id]) return id
    if (ledger.received?.includes(id) || ledger.cards.some(card => card.answer?.promptID === id)) return
    const cards = ledger.cards.map(card => view(card, assignment))
    const choices = input.draftCards ? draftChoices(input.text!, input.draftCards, cards) : input.choices
    const reopen = !!input.reopen && !!input.ordinary && !choices.length && input.author === "user"
    if (assignment.resolvedAt && !reopen) throw new Error("The assignment is resolved; reopen it explicitly first")
    const selected = choices.flatMap(choice => {
      const card = ledger.cards.find(item => item.id === choice.id)
      if (input.draftCards && card?.answer) {
        const author = card.answer.author === "user" ? "User" : "Coordinator"
        throw new Error(`${card.answer.option} · ${author} accepted; ${questionCode(view(card, assignment))} is no longer open`)
      }
      if (!card || view(card, assignment).state !== "open" || !card.options.includes(choice.option) ||
          (input.author === "coordinator" && card.needsUser)) return []
      return [{ card, option: choice.option }]
    })
    if (selected.length !== choices.length) throw new Error("A question is no longer open or needs the user’s answer")
    if (!selected.length && !input.ordinary) return
    if (Object.keys(ledger.deliveries).length >= 32) throw new Error("Too many thread submissions are awaiting delivery")
    const at = Date.now()
    if (input.author === "coordinator") ledger.lastAutomaticAnswer = at
    else ledger.lastHumanInput = at
    for (const { card, option } of selected) card.answer = { option, author: input.author, at, promptID: id, origin: input.origin }
    if (input.evidence) for (const { card } of selected) (ledger.evidence ??= {})[card.id] = input.evidence
    const answers = selected.map(({ card, option }) => `${card.text} → ${option}`).join("\n")
    const text = input.ordinary ? input.text! :
      [input.text, answers && `Accepted answer${selected.length === 1 ? "" : "s"} from ${input.author === "user" ? "the user" : "Coordinator"}:\n${answers}`].filter(Boolean).join("\n\n")
    ledger.deliveries[id] = { at, reopen, body: { id, text, metadata: { source: questionSource, author: input.author } } }
    return id
  })
}

export async function pendingSubmissions(thread: Binding) {
  const { ledger, assignment } = await snapshot(thread)
  return Object.entries(ledger.deliveries).filter(([, request]) =>
    (!assignment.resolvedAt || request.reopen) && request.at > (assignment.lastResolvedAt ?? 0)).map(([id]) => id)
}

export async function forgetSubmission(thread: Binding, id: string) {
  await update(thread, ledger => {
    if (!ledger.deliveries[id]) return
    delete ledger.deliveries[id]
    ledger.received = [...(ledger.received ?? []), id].slice(-64)
  })
}
