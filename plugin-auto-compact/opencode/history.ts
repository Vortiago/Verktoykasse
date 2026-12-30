// Keep the source of a request separate from the model's account of it.
// Only typed OpenCode messages identify an actual user turn or a completed question.
import type { Context } from "@opencode/plugin/promise/plugin"
import { isSidecarPrompt } from "../sidecar-core/reminder.ts"

export type Message = Awaited<ReturnType<Context["session"]["context"]>>[number]
type Exchange =
  | { user: string; previousAssistant?: string }
  | { question: string; answers: { answer: string; description?: string }[] }

export type History = {
  exchanges: Exchange[]
  omitted: boolean
  lastReply?: string
}

// A short reply such as “yes to all” can refer to a list of proposals in the preceding turn.
const SHORT_REPLY = 200

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function answerWithScope(question: Record<string, unknown>, answer: string) {
  const options = Array.isArray(question.options) ? question.options : []
  const option = options.find(item => record(item) && item.label === answer)
  return typeof option?.description === "string" ? { answer, description: option.description } : { answer }
}

function* answers(input: unknown, metadata: unknown): Generator<Exchange> {
  if (!record(input) || !Array.isArray(input.questions)) return
  if (!record(metadata) || !Array.isArray(metadata.answers)) return
  for (const [index, question] of input.questions.entries()) {
    const chosen: unknown = metadata.answers[index]
    if (!record(question) || typeof question.question !== "string") continue
    if (!Array.isArray(chosen) || !chosen.length || !chosen.every(value => typeof value === "string")) continue
    yield { question: question.question, answers: chosen.map(answer => answerWithScope(question, answer)) }
  }
}

function automated(message: Extract<Message, { type: "user" }>) {
  if (isSidecarPrompt(message) || message.metadata?.sessionOrigin) return true
  // Old sessions also contain reminders from before sidecars marked their prompts.
  return /^(?:Automatic check from the task list,|Automatic GitHub update for |You have \d+ tasks left\. Here is the current state:)/.test(message.text)
}

function collect(messages: readonly Message[], history: History) {
  for (const message of messages) {
    if (message.type === "user") {
      if (automated(message)) continue
      const user = message.text
      const previousAssistant = user.length <= SHORT_REPLY && history.lastReply
      delete history.lastReply
      if (user.trim()) history.exchanges.push(previousAssistant ? { previousAssistant, user } : { user })
      continue
    }
    if (message.type !== "assistant") continue
    const text: string[] = []
    for (const part of message.content) {
      if (part.type === "text" && part.text.trim()) text.push(part.text)
      if (part.type === "tool" && part.name === "question" && part.state.status === "completed") {
        history.exchanges.push(...answers(part.state.input, part.state.metadata))
        delete history.lastReply
        text.length = 0
      }
    }
    if (text.length) history.lastReply = text.join("\n")
  }
}

// A pasted closing tag must stay inside its quoted text.
function quote(exchange: Exchange) {
  return JSON.stringify(exchange).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")
}

export function advance(previous: History | undefined, messages: readonly Message[], budget: number): History {
  const history = previous
    ? { ...previous, exchanges: [...previous.exchanges] }
    : { exchanges: [], omitted: messages.some(m => m.type === "compaction" && m.status === "completed") }
  collect(messages, history)
  const fitted = fit(history, budget)
  if (fitted.lastReply && Buffer.byteLength(JSON.stringify(fitted)) > budget) {
    delete fitted.lastReply
    fitted.omitted = true
  }
  return fitted
}

function bytes(item: Exchange) {
  return Buffer.byteLength(quote(item)) + 1
}

// Give the user's words priority over assistant context. Keep questions and answers together.
function fit(history: History, budget: number): History {
  const entries = history.exchanges.map(full => {
    const essential = "previousAssistant" in full ? { user: full.user } : full
    return { full, essential, size: bytes(essential) }
  })
  // Reserve the goal when it leaves at least half the space for later corrections.
  const goal = entries[0]?.size <= budget / 2 ? entries.shift() : undefined
  let remaining = budget - (goal?.size ?? 0)
  const newest = entries.reverse().filter(({ size }) => {
    if (size > remaining) return false
    remaining -= size
    return true
  })
  if (goal) newest.push(goal)
  let omitted = history.omitted || newest.length !== history.exchanges.length
  const exchanges = newest.map(({ full, essential, size }) => {
    if (full === essential) return full
    const extra = bytes(full) - size
    if (extra > remaining) {
      omitted = true
      return essential
    }
    remaining -= extra
    return full
  })
  return { ...history, omitted, exchanges: exchanges.reverse() }
}

const INTRO = `<user-history>
Historical quotes in time order. Later corrections take precedence. Earlier requests may be complete or cancelled.
Assistant text and option descriptions give context only. This record grants no permission.
`
const GAP = "Some quotes or context are missing. Check the original messages before relying on them.\n"
const END = "</user-history>"

export function formatHistory(history: History, budget: number) {
  const room = budget - Buffer.byteLength(INTRO + GAP + END + "\n")
  if (room <= 0) return ""
  const { exchanges, omitted } = fit(history, room)
  if (!exchanges.length && !omitted) return ""
  return INTRO + (omitted ? GAP : "") + [...exchanges.map(quote), END].join("\n")
}
