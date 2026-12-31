// The host owns question records and the first accepted answer.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { lstat, readdir } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { binding, optional, recordFile, recordOwner, sameBinding, save, sessionID, state, threadRecord, workerID, type Assignment, type Binding } from "../background/records.ts"
import type { Message } from "../background/worker.ts"
import { checkQuestion } from "./worker/shape.ts"

export const questionSource = "ocfleet.question-answer"
export const automaticAnswerSource = "ocfleet.coordinator-answer"
export const visibleQuestionLimit = 4
export type Card = {
  id: string
  text: string
  options: string[]
  openedAt: number
  discoveredAt?: number
  needsUser: boolean
  attention?: "prior-answer" | "automatic-follow-up"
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
export type CardView = Card & { state: "open" | "answered" | "retired" }
export type Evidence = { kind: "instruction", messageID: string, text: string } | { kind: "branch", text: string }

function identity(prefix: string, thread: Binding, key: string) {
  const hash = createHash("sha256").update(JSON.stringify([thread.worker, thread.session, thread.owner, key])).digest("hex")
  return `${prefix}_${hash}`
}

export async function locked<T>(path: string, operation: () => Promise<T>) {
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
    if (!sameBinding(await binding(thread.worker, thread.owner), thread)) throw new Error("The thread binding changed")
    if (before !== JSON.stringify(ledger)) await save(join(directory, "questions.json"), ledger)
    return result
  })
}

export async function ownedThread(owner: string, target: { worker: string, session: string }) {
  const thread = await binding(target.worker, owner)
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
      const thread = await binding(worker, owner)
      if (thread) threads.push(thread)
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

export function questionAttention(card: Card) {
  if (card.attention === "prior-answer") return "Prior answer unverified"
  if (card.attention === "automatic-follow-up") return "Follow-up to an automatic reply"
}

function knownSubmission(ledger: Ledger, id: string) {
  return ledger.received?.includes(id) || Object.hasOwn(ledger.deliveries, id) ||
    ledger.cards.some(card => card.answer?.promptID === id)
}

function withholdReplayedAnswers(ledger: Ledger, assignment: Assignment, receipt: Message) {
  if (typeof receipt.text !== "string" || !receipt.text || receipt.text.length > 32_000 ||
      ledger.cards.some(card => card.answer?.promptID === receipt.id) ||
      ledger.deliveries[receipt.id]?.body?.text === receipt.text) return
  const lines = receipt.text.split("\n")
  const header = lines.findIndex(line => /^Accepted answers? from (?:the user|Coordinator):$/.test(line))
  const choices = header < 0 ? new Set<string>() : new Set(lines.slice(header + 1))
  for (const card of ledger.cards) {
    if (card.openedAt > receipt.time.created || view(card, assignment).state !== "open") continue
    if (card.options.some(option => choices.has(`${card.text} → ${option}`)) ||
        (header < 0 && optionsInText(receipt.text, [view(card, assignment)]).length)) {
      // A worker receipt can only withhold automation. Only host submissions record an answer.
      card.needsUser = true
      card.attention = "prior-answer"
    }
  }
}

export async function observeQuestions(thread: Binding, messages: Message[], earlierUser?: Message, title?: string) {
  type Observation = { question: NonNullable<ReturnType<typeof checkQuestion>>, call: string, at: number, user?: Message }
  const observations: (Observation | { receipt: Message })[] = []
  let user = earlierUser
  if (user?.metadata?.source === questionSource) observations.push({ receipt: user })
  for (const message of [...messages].reverse()) {
    if (message.type === "idle") user = undefined
    if (message.type === "user") {
      user = message
      if (message.metadata?.source === questionSource) observations.push({ receipt: message })
    }
    if (message.type !== "assistant") continue
    for (const part of message.content ?? []) {
      if (part.type !== "tool" || part.name !== "ask_question" || !part.id ||
          !/^[\w-]{1,128}$/.test(part.id) || part.state?.status !== "completed") continue
      const output = part.state.content?.find(item => item.type === "text")?.text
      if (!output || output.length > 8_192) continue
      try {
        const question = checkQuestion(JSON.parse(output))
        if (question) observations.push({ question, call: `${message.id}/${part.id}`, at: message.time.created, user })
      } catch { /* A malformed worker record is not a question. */ }
    }
  }
  if (!observations.length) return
  await update(thread, (ledger, assignment) => {
    if (assignment.resolvedAt) return
    if (title) ledger.title = title.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 72) || ledger.title
    for (const observation of observations) {
      if ("receipt" in observation) {
        withholdReplayedAnswers(ledger, assignment, observation.receipt)
        continue
      }
      const { question, call, at, user } = observation
      if (at <= Math.max(assignment.lastResolvedAt ?? 0, ledger.prunedThrough ?? 0)) continue
      const id = identity("card", thread, call)
      const automaticOrigin = user?.metadata?.source === automaticAnswerSource ||
        ledger.cards.some(card => card.answer?.author === "coordinator" && card.answer.promptID === user?.id)
      const existing = ledger.cards.find(card => card.id === id)
      if (existing) {
        if (!existing.answer && automaticOrigin) {
          existing.needsUser = true
          existing.attention ??= "automatic-follow-up"
        }
        continue
      }
      if (ledger.cards.length >= 64) {
        const oldestClosed = ledger.cards.findIndex(card => view(card, assignment).state !== "open")
        if (oldestClosed < 0) break
        ledger.prunedThrough = Math.max(ledger.prunedThrough ?? 0, ledger.cards[oldestClosed].openedAt)
        if (ledger.evidence) delete ledger.evidence[ledger.cards[oldestClosed].id]
        ledger.cards.splice(oldestClosed, 1)
      }
      const lastHuman = Math.max(ledger.lastHumanInput ?? 0, assignment.lastTrustedInputAt ?? 0)
      const unansweredExchange = ledger.lastAutomaticAnswer && ledger.lastAutomaticAnswer <= at && ledger.lastAutomaticAnswer >= lastHuman
      const attention = automaticOrigin || unansweredExchange ? "automatic-follow-up" : undefined
      const unknownSubmission = user?.metadata?.source === questionSource && !knownSubmission(ledger, user.id)
      ledger.cards.push({ ...question, id, openedAt: at, discoveredAt: Date.now(),
        needsUser: !user || !!attention || unknownSubmission, attention })
    }
  })
}

export function questionCode(card: CardView) { return `#${card.id.slice(-8)}` }
export function isBulkAnswer(text: string) { return /^yes\s+to\s+all\b/i.test(text.trimStart()) }

const directive = /^(?:use|choose|keep|pick|go with)\s+/i
const uncertainty = /[?\r\n]|\b(?:if|unless|until|when|once|assuming|provided|depending on|as long as|maybe|perhaps|probably|possibly|tentatively|may|might|could|would|consider|pending|not|never|or|but|instead of|i think|i guess)\b/i
const followUp = /\s+and\s+(?:also\s+)?(?:add|include|update|run|write|check|verify|document)\s+[^,.;!?]+$/i
const accessDecision = /\b(?:access|permissions?|privileges?|credentials?|secrets?|sudo|admin(?:istrator)?|allow(?:list|ing)?|whitelist|grant(?:ing)?|authori[sz]\w*)\b/i

function codesIn(text: string): string[] { return text.toLowerCase().match(/#[a-f0-9]{8}\b/g) ?? [] }

export function coordinatorCandidate(text: string) {
  return codesIn(text).length > 0 || directive.test(text.trimStart()) && /\bfor\b/i.test(text)
}

function words(text: string) { return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ") }

function subjectKey(text: string) {
  const phrase = text.trim().toLowerCase().replace(/^(?:the|a|an)\s+/, "")
  return /^[\p{L}\p{N}][\p{L}\p{N}\s'-]*$/u.test(phrase) ? words(phrase) : ""
}

function questionSubject(text: string) {
  const question = text.trim().replace(/\?$/, "")
  const shape = /^(?:what|which) [\p{L}\p{N} -]+ should (.+) (?:use|be(?: in)?)$/iu.exec(question) ??
    /^(?:what|which) [\p{L}\p{N} -]+ (?:should (?:we|you) use|to use) for (.+)$/iu.exec(question)
  return subjectKey(shape?.[1] ?? "")
}

function mentions(text: string, phrase: string) {
  return !!phrase && ` ${words(text)} `.includes(` ${phrase} `)
}

export function asksCurrentBranch(text: string) {
  const question = text.trim().replace(/[?]$/, "").toLowerCase()
  return /^(?:what|which) is (?:(?:the|this thread's|your) )?current (?:git )?branch$/.test(question) ||
    /^(?:what|which) (?:git )?branch (?:is (?:this thread|the worker|the worktree)|are (?:we|you)) (?:currently )?on$/.test(question)
}

export function permitsAutomaticAnswer(card: CardView, option: string) {
  return !accessDecision.test(`${card.text} ${option}`)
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
  if (uncertainty.test(line)) return []
  const codes = codesIn(line)
  if (codes.length > 1) return []
  const code = codes[0]
  if (code) {
    open = open.filter(card => questionCode(card) === code)
    if (open.length !== 1) return []
    line = line.replace(code, "").trim().replace(/[.!]$/, "")
  }
  const requested = line.replace(directive, "")
  const decision = requested.replace(followUp, "").trim()
  const mixed = decision !== requested
  const matches = open.flatMap(card => card.options.flatMap(option => {
    const label = option.toLowerCase()
    if (decision === label && (code || (scope === "thread" && !mixed))) return [{ id: card.id, option }]
    const prefix = `${label} for `
    const subject = decision.startsWith(prefix) && subjectKey(decision.slice(prefix.length))
    return subject && subject === questionSubject(card.text) ? [{ id: card.id, option }] : []
  }))
  if (matches.length !== 1) return []
  const match = matches[0]
  const alternatives = open.find(card => card.id === match.id)!.options.filter(option => option !== match.option)
  if (alternatives.some(option => mentions(requested, words(option)))) return []
  return matches
}

export function instructionEvidence(card: CardView, option: string, quote: string, history: { id: string, text: string }[],
  peers: CardView[] = []): Evidence | undefined {
  if (!permitsAutomaticAnswer(card, option) || accessDecision.test(quote)) return
  const index = history.findLastIndex(message => message.text.trim() === quote)
  if (index < 0 || !optionsInText(quote, [card], "coordinator").some(match => match.option === option)) return
  const subject = questionSubject(card.text)
  const code = codesIn(quote)[0]
  if (!code && !directive.test(quote)) return
  if (peers.some(peer => code ? questionCode(peer) === code :
    (subject && questionSubject(peer.text) === subject) || words(peer.text) === words(card.text))) return
  for (const message of history.slice(index + 1)) {
    const text = message.text.trim()
    const named = codesIn(text)
    const laterSubject = directive.test(text) ? subjectKey(text.match(/\s+for\s+(.+?)[.!]?$/i)?.[1] ?? "") : ""
    const otherSubject = laterSubject && !/^(?:it|its|this|that|those|these|them|both|same|everything)\b/.test(laterSubject)
    const relevant = named.length ? named.includes(questionCode(card)) : mentions(text, subject) ||
      /^(?:never mind|scratch that|hold off|cancel that|i(?:'ve| have)? changed my mind)\b/i.test(text) ||
      (!otherSubject && card.options.some(label => mentions(text, words(label))))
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
          (input.author === "coordinator" && (card.needsUser || !permitsAutomaticAnswer(view(card, assignment), choice.option)))) return []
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
